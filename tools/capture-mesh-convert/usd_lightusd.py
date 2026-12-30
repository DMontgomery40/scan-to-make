"""LightUSD backend for capture-mesh-convert: stage reading, asset boundary, transforms, UVs, materials."""
import functools
import hashlib
import io
import json
import math
import re
import struct
import zipfile
from pathlib import Path

from textures import SURFACE_MAPS, UnsupportedTexture, safe_stem
from usd_xform import GPRIM_TYPES, IMAGEABLE_TYPES, authored_default, has_time_varying_xform, world_transform


def _split_package_path(src, ident):
    """Split a package-relative identifier '<outer>[<inner>]' into (outer, inner), or (ident, '')."""
    if not ident.endswith("]") or "[" not in ident:
        return ident, ""
    src_abs = str(src.resolve())
    # Prefer a split whose outer matches src (handles directory names containing '[').
    idx = ident.find("[")
    while idx != -1:
        outer = ident[:idx]
        inner = ident[idx + 1:-1]
        if outer and inner:
            try:
                if str(Path(outer).resolve()) == src_abs:
                    return outer, inner
            except OSError:
                pass
        idx = ident.find("[", idx + 1)
    first = ident.find("[")
    return ident[:first], ident[first + 1:-1]


def _layer_bytes(src, ident):
    """Return (relative name, bytes) for a layer/asset identifier inside src, or raise."""
    src_abs = str(src.resolve())
    outer, inner = _split_package_path(src, ident)
    if inner:
        if str(Path(outer).resolve()) != src_abs:
            raise RuntimeError(f"asset boundary: dependency outside package: {ident}")
        with zipfile.ZipFile(src) as z:
            try:
                return inner, z.read(inner)
            except KeyError:
                raise RuntimeError(f"asset boundary: packaged entry missing: {ident}") from None
    if str(Path(ident).resolve()) != src_abs:
        raise RuntimeError(f"asset boundary: dependency outside source: {ident}")
    if zipfile.is_zipfile(src):
        with zipfile.ZipFile(src) as z:
            first = z.infolist()[0].filename
            return first, z.read(first)
    return src.name, src.read_bytes()


def _layer_digest(src, ident):
    """(relative name, sha256, bytes) for a layer or asset inside src, read in 1 MiB pieces."""
    src_abs = str(src.resolve())
    outer, inner = _split_package_path(src, ident)
    digest, size = hashlib.sha256(), 0

    def read(stream):
        nonlocal size
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            digest.update(chunk)
            size += len(chunk)

    if inner:
        if str(Path(outer).resolve()) != src_abs:
            raise RuntimeError(f"asset boundary: dependency outside package: {ident}")
        with zipfile.ZipFile(src) as z:
            try:
                with z.open(inner) as stream:
                    read(stream)
            except KeyError:
                raise RuntimeError(f"asset boundary: packaged entry missing: {ident}") from None
        return inner, digest.hexdigest(), size
    if str(Path(ident).resolve()) != src_abs:
        raise RuntimeError(f"asset boundary: dependency outside source: {ident}")
    if zipfile.is_zipfile(src):
        with zipfile.ZipFile(src) as z:
            first = z.infolist()[0].filename
            with z.open(first) as stream:
                read(stream)
        return first, digest.hexdigest(), size
    with open(src, "rb") as stream:
        read(stream)
    return src.name, digest.hexdigest(), size


# LightUSD's dependency_report() refuses a package over 512 MB and has no setting for it; the app takes 1 GB.
REPORT_MAX_BYTES = 512 * 1024 * 1024
LAYER_SUFFIXES = (".usd", ".usda", ".usdc", ".usdz")


def _package_outline(src):
    """The same package with every non-layer entry (textures) emptied: all a dependency report reads."""
    outline = io.BytesIO()
    with zipfile.ZipFile(src) as package, zipfile.ZipFile(outline, "w", zipfile.ZIP_STORED) as out:
        for entry in package.infolist():
            if entry.compress_type != zipfile.ZIP_STORED:
                raise RuntimeError(f"asset boundary: compressed USDZ entry: {entry.filename}")
            layer = entry.filename.lower().endswith(LAYER_SUFFIXES)
            info = zipfile.ZipInfo(entry.filename)
            # USDZ needs each entry's data on a 64-byte boundary; the padding is an extra field of at least 4 bytes.
            pad = -(outline.tell() + 30 + len(entry.filename.encode())) % 64
            pad += 64 if 0 < pad < 4 else 0
            info.extra = struct.pack("<HH", 0x1986, pad - 4) + bytes(pad - 4) if pad else b""
            out.writestr(info, package.read(entry) if layer else b"\0")
    return outline.getvalue()


def _dependency_report(lightusd, src):
    resolver = lightusd.AssetResolver()
    if src.stat().st_size > REPORT_MAX_BYTES and zipfile.is_zipfile(src):
        resolver.register_memory(str(src), _package_outline(src))
    return resolver.dependency_report(str(src))


def check_asset_boundary(lightusd, src):
    """Verify every USD dependency resolves inside src before composing the stage.

    Returns (contributing_layers, resolved_assets_map).
    """
    rep_json, ok = _dependency_report(lightusd, src)
    rep = json.loads(rep_json)
    deps = rep.get("dependencies", [])
    unresolved = []
    for dep in deps:
        if dep.get("status") != "resolved" or not dep.get("resolvedIdentifier"):
            unresolved.append(dep.get("resolvedIdentifier") or dep.get("authoredPath") or "<unknown>")
    if unresolved or not ok or not rep.get("complete", False):
        if not unresolved:
            unresolved = list(rep.get("diagnostics") or ["incomplete dependency report"])
        raise RuntimeError(f"asset boundary: unresolved dependencies: {sorted(map(str, unresolved))}")

    idents = [str(src)]
    resolved_by_loc = {}
    resolved_by_authored = {}
    for dep in deps:
        referring = dep.get("referringLayer")
        if referring:
            idents.append(str(referring))
        resolved = str(dep["resolvedIdentifier"])
        idents.append(resolved)
        loc = dep.get("location") or ""
        authored = dep.get("authoredPath") or ""
        if loc:
            resolved_by_loc[(loc, authored)] = resolved
        if authored and authored not in resolved_by_authored:
            resolved_by_authored[authored] = resolved

    out = {}
    for ident in idents:
        name, digest, size = _layer_digest(src, ident)
        out[name] = {"identifier": name, "sha256": digest, "bytes": size}
    return [out[k] for k in sorted(out)], (resolved_by_loc, resolved_by_authored)


def _parse_authored_stage_header(usda_text):
    """Return the set of top-level metadata keys authored in a #usda 1.0 (...) stage header."""
    # Find the outer stage metadata '(' ... ')' after the #usda line, ignoring strings and nested braces.
    i = usda_text.find("(")
    if i < 0:
        return set()
    i += 1
    n = len(usda_text)
    keys = set()
    depth = 0
    in_line_start = True
    while i < n:
        ch = usda_text[i]
        # Skip triple-quoted or double-quoted strings and @asset@ paths
        if ch == '"':
            if usda_text[i:i + 3] == '"""':
                end = usda_text.find('"""', i + 3)
                i = n if end < 0 else end + 3
            else:
                i += 1
                while i < n:
                    if usda_text[i] == "\\":
                        i += 2
                        continue
                    if usda_text[i] == '"':
                        i += 1
                        break
                    i += 1
            in_line_start = False
            continue
        if ch == "@":
            end = usda_text.find("@", i + 1)
            i = n if end < 0 else end + 1
            in_line_start = False
            continue
        if ch == "#":
            end = usda_text.find("\n", i)
            i = n if end < 0 else end + 1
            in_line_start = True
            continue
        if ch in "{[":
            depth += 1
            in_line_start = False
            i += 1
            continue
        if ch in "}]":
            depth = max(0, depth - 1)
            in_line_start = False
            i += 1
            continue
        if ch == ")" and depth == 0:
            break
        if ch == "\n":
            in_line_start = True
            i += 1
            continue
        if ch in " \t\r":
            i += 1
            continue
        if depth == 0 and in_line_start and (ch.isalpha() or ch == "_"):
            j = i + 1
            while j < n and (usda_text[j].isalnum() or usda_text[j] in "_:"):
                j += 1
            token = usda_text[i:j]
            k = j
            while k < n and usda_text[k] in " \t":
                k += 1
            if k < n and usda_text[k] == "=":
                keys.add(token)
            i = j
            in_line_start = False
            continue
        in_line_start = False
        i += 1
    return keys


def stage_authored_metadata_keys(stage):
    """Remove prims from an already-read stage and inspect its #usda stage metadata header."""
    for rp in list(stage.root_prims):
        stage.remove_prim(rp.path)
    return _parse_authored_stage_header(stage.export_usda())


def _to_int_list(values):
    if values is None:
        return []
    if len(values) == 0:
        return []
    try:
        return memoryview(values).tolist()
    except (TypeError, NotImplementedError, ValueError):
        return list(values)


def _det3(m00, m01, m02, m10, m11, m12, m20, m21, m22):
    return (
        m00 * (m11 * m22 - m12 * m21)
        - m01 * (m10 * m22 - m12 * m20)
        + m02 * (m10 * m21 - m11 * m20)
    )


def _transform_point_proj(m, x, y, z):
    wx = x * m[0][0] + y * m[1][0] + z * m[2][0] + m[3][0]
    wy = x * m[0][1] + y * m[1][1] + z * m[2][1] + m[3][1]
    wz = x * m[0][2] + y * m[1][2] + z * m[2][2] + m[3][2]
    ww = x * m[0][3] + y * m[1][3] + z * m[2][3] + m[3][3]
    if ww == 0.0:
        return float("inf"), float("inf"), float("inf")
    return wx / ww, wy / ww, wz / ww


def _has_material_bind_subsets(prim):
    for child in prim.children:
        if child.type_name == "GeomSubset":
            fam = authored_default(child, "familyName")
            if fam == "materialBind" or any(r == "material:binding" or r.startswith("material:binding:") for r in child.relationships):
                return True
    return False


def _file_key(src):
    status = Path(src).stat()
    return str(src), status.st_mtime_ns, status.st_size


def _load_without_attributes(src, size, composed):
    """A second copy of the stage, small enough to write out as text, and its prims."""
    import lightusd
    stage = lightusd.load(src, composed=composed, preserve_native_instances=composed, max_memory=max(512 * 1024 * 1024, size * 4))
    prims, pending = [], list(stage.root_prims)
    while pending:
        prim = pending.pop()
        prims.append(prim)
        pending.extend(prim.children)
        for name in list(prim.attributes):
            prim.remove_property(name)
    return stage, prims


@functools.lru_cache(maxsize=1)
def _can_have_instances(src, _modified, size):
    """Whether the file composes anything. Without that, a prim marked instanceable is an ordinary prim."""
    stage, _ = _load_without_attributes(src, size, composed=False)
    text = stage.export_usda()
    stage.close()
    return re.search(r"\b(references|payload|inherits|specializes|variantSets|variants|subLayers)\s*=", text) is not None


@functools.lru_cache(maxsize=1)
def _strong_bindings(src, _modified, size):
    """Paths whose material:binding overrides their descendants' own (bindMaterialAs = strongerThanDescendants)."""
    # LightUSD 1.0.0 keeps a relationship's metadata but has no call to read it. A binding is strong when removing it
    # also removes the setting from the written stage.
    stage, prims = _load_without_attributes(src, size, composed=True)

    def count():
        return stage.export_usda().count('bindMaterialAs = "strongerThanDescendants"')

    strong, left = set(), count()
    for prim in prims:
        if not left:
            break
        if "material:binding" not in prim.relationships:
            continue
        path = prim.path
        prim.relationship("material:binding").remove()
        remaining = count()
        if remaining < left:
            strong.add(path)
        left = remaining
    stage.close()
    return frozenset(strong)


def _bound_material(stage, prim, src):
    """The nearest binding's material, unless an ancestor's binding is stronger than its descendants' (the highest wins).

    As in OpenUSD, a binding to something that isn't a material still counts: when it wins, nothing is bound."""
    chain = []
    cur = prim
    while cur is not None:
        chain.append(cur)
        cur = cur.parent
    bound = []
    for node in reversed(chain):
        if any(r.startswith("material:binding:collection") for r in node.relationships):
            raise UnsupportedTexture("collection material bindings are not exported")
        if "material:binding" not in node.relationships:
            continue
        targets = node.relationship("material:binding").targets
        if targets:
            bound.append((node.path, targets[0]))
    if not bound:
        return None
    chosen = bound[-1][1]
    if len({target for _, target in bound}) > 1:
        strong = _strong_bindings(*_file_key(src))
        chosen = next((target for path, target in bound if path in strong), chosen)
    material = stage.get_prim_at(chosen)
    return material if material is not None and material.type_name == "Material" else None


def _shader_source(stage, attr, shader_id, output=None):
    if attr is None or not attr.is_connection or not attr.connections:
        raise UnsupportedTexture("missing shader connection")
    conn = attr.connections[0]
    if "." not in conn:
        raise UnsupportedTexture("missing shader connection")
    prim_path, prop_name = conn.split(".", 1)
    if not prop_name.startswith("outputs:"):
        raise UnsupportedTexture(f"expected {shader_id} {output or ''} connection")
    out_name = prop_name[len("outputs:"):]
    shader = stage.get_prim_at(prim_path)
    if (
        shader is None
        or shader.type_name != "Shader"
        or authored_default(shader, "info:id") != shader_id
        or (output and out_name != output)
    ):
        raise UnsupportedTexture(f"expected {shader_id} {output or ''} connection")
    return shader


def _interface_value(stage, prim, prop_name):
    """Follow literal material interface inputs, never evaluate shader code."""
    cur_prim, cur_prop = prim, prop_name
    for _ in range(8):
        if cur_prim is None or cur_prop not in cur_prim.attributes:
            return None
        attr = cur_prim.attribute(cur_prop)
        if attr.has_timesamples:
            raise UnsupportedTexture("time-sampled base-colour graph")
        if not attr.is_connection or not attr.connections:
            if not attr.has_authored_default or attr.is_default_blocked:
                return None
            return attr.get()
        conn = attr.connections[0]
        if "." not in conn:
            raise UnsupportedTexture("computed material interface value")
        t_prim_path, t_prop = conn.split(".", 1)
        if not t_prop.startswith("inputs:"):
            raise UnsupportedTexture("computed material interface value")
        cur_prim = stage.get_prim_at(t_prim_path)
        cur_prop = t_prop
    raise UnsupportedTexture("material interface connection cycle/depth")


def _resolve_texture_asset(tex_prim, resolved_maps):
    if "inputs:file" not in tex_prim.attributes:
        return None
    file_attr = tex_prim.attribute("inputs:file")
    if file_attr.is_connection or not file_attr.has_authored_default or file_attr.is_default_blocked:
        return None
    authored = file_attr.get()
    if not authored:
        return None
    resolved_by_loc, resolved_by_authored = resolved_maps
    loc = f"{tex_prim.path}.inputs:file"
    resolved = resolved_by_loc.get((loc, str(authored)))
    if not resolved:
        resolved = resolved_by_authored.get(str(authored))
    return resolved


def _shader_has_time_samples(shader):
    for an in shader.attributes:
        if an.startswith("inputs:") and shader.attribute(an).has_timesamples:
            return True
    return False


def base_colour_lightusd(stage, prim, src, resolved_maps):
    if _has_material_bind_subsets(prim):
        raise UnsupportedTexture("per-face material subsets are not exported")
    material = _bound_material(stage, prim, src)
    if material is None:
        return None
    surf_out = material.attribute("outputs:surface") if "outputs:surface" in material.attributes else None
    surface = _shader_source(stage, surf_out, "UsdPreviewSurface", "surface")
    diffuse_attr = surface.attribute("inputs:diffuseColor") if "inputs:diffuseColor" in surface.attributes else None
    is_shader_output = False
    if diffuse_attr is not None and diffuse_attr.is_connection and diffuse_attr.connections:
        conn = diffuse_attr.connections[0]
        if "." in conn and conn.split(".", 1)[1].startswith("outputs:"):
            is_shader_output = True
    if not is_shader_output:
        colour = _interface_value(stage, surface, "inputs:diffuseColor")
        colour = tuple(float(c) for c in colour) if colour is not None else (0.18, 0.18, 0.18)
        if len(colour) != 3 or not all(math.isfinite(v) for v in colour):
            raise RuntimeError("non-finite base colour")
        return {"colour": colour, "materialPrim": material.path}

    texture = _shader_source(stage, diffuse_attr, "UsdUVTexture", "rgb")
    for name, default in (("inputs:scale", (1, 1, 1, 1)), ("inputs:bias", (0, 0, 0, 0))):
        if name in texture.attributes:
            inp = texture.attribute(name)
            val = inp.get() if inp.has_authored_default and not inp.is_default_blocked else None
            if inp.is_connection or (val is not None and tuple(val) != default):
                short = name.split(":", 1)[1]
                raise UnsupportedTexture(f"texture {short} is not identity")
    st_attr = texture.attribute("inputs:st") if "inputs:st" in texture.attributes else None
    reader = _shader_source(stage, st_attr, "UsdPrimvarReader_float2", "result")
    uv_name = _interface_value(stage, reader, "inputs:varname")
    if not uv_name:
        raise UnsupportedTexture("UV reader requires a literal primvar name")
    colour_space = _interface_value(stage, texture, "inputs:sourceColorSpace")
    if colour_space not in (None, "auto", "sRGB"):
        raise UnsupportedTexture("linear/raw texture colour space cannot be represented in MTL")
    resolved_path = _resolve_texture_asset(texture, resolved_maps)
    if not resolved_path:
        raise RuntimeError("texture asset is missing or unresolved")
    asset_name, data = _layer_bytes(src, resolved_path)
    try:
        from PIL import Image
    except ImportError as exc:
        raise RuntimeError("texture decoding requires Pillow (pip install Pillow)") from exc
    with Image.open(io.BytesIO(data)) as image:
        image.load()
        size, image_format = image.size, image.format
        wrap_metadata = {name: image.info.get(name, "black") for name in ("wrapS", "wrapT")}
        if image_format != "PNG":
            buffer = io.BytesIO()
            image.convert("RGBA" if "A" in image.getbands() else "RGB").save(buffer, format="PNG")
            data = buffer.getvalue()
    wrap = []
    for name in ("wrapS", "wrapT"):
        an = "inputs:" + name
        inp = texture.attribute(an) if an in texture.attributes else None
        if inp is not None and inp.is_connection:
            raise UnsupportedTexture("connected texture wrapping")
        value = inp.get() if (inp is not None and inp.has_authored_default and not inp.is_default_blocked) else None
        value = "useMetadata" if value is None else str(value)
        if value == "useMetadata":
            value = wrap_metadata[name]
        if value not in ("black", "repeat", "clamp", "mirror"):
            raise UnsupportedTexture(f"invalid texture wrapping {name}={value!r}")
        wrap.append(value)
    texture_warnings = []
    if "black" in wrap and all(value in ("black", "repeat") for value in wrap):
        texture_warnings.append(
            f"texture wrapping {wrap}: MTL exports repeat instead of black border; "
            "sampling/filtering at or outside the unit square may differ"
        )
    elif wrap not in (["repeat", "repeat"], ["clamp", "clamp"]):
        raise UnsupportedTexture(f"unsupported texture wrapping {wrap}")
    for shader in (surface, texture, reader):
        if _shader_has_time_samples(shader):
            raise UnsupportedTexture("time-sampled base-colour graph")
    return {
        "colour": (1, 1, 1),
        "materialPrim": material.path,
        "uvPrimvar": str(uv_name),
        "png": data,
        "sourceAsset": asset_name,
        "imageSize": list(size),
        "sourceFormat": image_format,
        "clamp": wrap[0] == "clamp",
        "wrapModes": wrap,
        "textureWarnings": texture_warnings,
    }


def surface_maps_lightusd(stage, prim, src, resolved_maps, uv_name):
    material = _bound_material(stage, prim, src)
    if material is None:
        return [], []
    surf_out = material.attribute("outputs:surface") if "outputs:surface" in material.attributes else None
    try:
        surface = _shader_source(stage, surf_out, "UsdPreviewSurface", "surface")
    except UnsupportedTexture:
        return [], []
    maps, warnings = [], []
    for role, input_name, output in SURFACE_MAPS:
        an = "inputs:" + input_name
        if an not in surface.attributes:
            continue
        inp = surface.attribute(an)
        if not inp.is_connection or not inp.connections:
            continue
        try:
            texture = _shader_source(stage, inp, "UsdUVTexture", output)
            st_attr = texture.attribute("inputs:st") if "inputs:st" in texture.attributes else None
            reader = _shader_source(stage, st_attr, "UsdPrimvarReader_float2", "result")
            if _interface_value(stage, reader, "inputs:varname") != uv_name:
                raise UnsupportedTexture("UV set differs from the base colour's")
            for tan in texture.attributes:
                if not tan.startswith("inputs:"):
                    continue
                ta = texture.attribute(tan)
                if ta.has_timesamples or (ta.is_connection and tan != "inputs:st"):
                    raise UnsupportedTexture("animated or computed texture inputs")
            resolved_path = _resolve_texture_asset(texture, resolved_maps)
            if not resolved_path:
                raise UnsupportedTexture("texture asset is missing or unresolved")
            asset_name, data = _layer_bytes(src, resolved_path)
            from PIL import Image
            with Image.open(io.BytesIO(data)) as image:
                image.load()
                size, image_format, bands = image.size, image.format, image.getbands()
                if image_format != "PNG":
                    buffer = io.BytesIO()
                    image.save(buffer, format="PNG")
                    data = buffer.getvalue()
            scale_val = authored_default(texture, "inputs:scale")
            bias_val = authored_default(texture, "inputs:bias")
            space = _interface_value(stage, texture, "inputs:sourceColorSpace")
            maps.append({
                "role": role,
                "png": data,
                "sourceAsset": asset_name,
                "imageSize": list(size),
                "sourceFormat": image_format,
                "channels": "".join(bands),
                "output": output,
                "uvPrimvar": uv_name,
                "sourceColorSpace": str(space) if space else "auto",
                "scale": [float(x) for x in scale_val] if scale_val is not None else [1, 1, 1, 1],
                "bias": [float(x) for x in bias_val] if bias_val is not None else [0, 0, 0, 0],
            })
        except (UnsupportedTexture, OSError, ValueError) as exc:
            warnings.append(f"{role} map not exported: {exc}")
    return maps, warnings


def uv_coordinates_lightusd(prim, name, counts, indices, point_count):
    """Expand indexed/inherited UVs with LightUSD, preserving authored face-corner order."""
    pv_name = "primvars:" + name
    idx_name = pv_name + ":indices"
    # The nearest prim with UV values has them; a descendant inherits only constant ones.
    owner = prim
    while owner is not None:
        attr = owner.attribute(pv_name) if pv_name in owner.attributes else None
        if attr is not None and (attr.has_timesamples or (attr.has_authored_default and not attr.is_default_blocked)):
            break
        owner = owner.parent
    if owner is None or (owner.path != prim.path and (attr.interpolation or "constant") != "constant"):
        return None
    idx_attr = owner.attribute(idx_name) if idx_name in owner.attributes else None
    elem_size = attr.metadata("elementSize")
    if elem_size is not None and int(elem_size) != 1:
        raise RuntimeError("UV elementSize must be 1")
    if attr.has_timesamples or (idx_attr is not None and idx_attr.has_timesamples):
        raise UnsupportedTexture("time-sampled UV primvar")
    raw_values = attr.get()
    if raw_values is None:
        return None
    mode = attr.interpolation or "constant"
    expected = {
        "constant": 1,
        "uniform": len(counts),
        "vertex": point_count,
        "varying": point_count,
        "faceVarying": len(indices),
    }
    if mode not in expected:
        raise RuntimeError(f"invalid UV cardinality/interpolation: {mode}")

    isfinite = math.isfinite
    raw_pairs = []
    if len(raw_values) > 0:
        raw_list = None
        try:
            mv = memoryview(raw_values)
            if mv.ndim != 2 or mv.shape[1] != 2:
                raise RuntimeError("UVs must be finite float2 values")
            raw_list = mv.tolist()
        except (TypeError, NotImplementedError, ValueError):
            raw_list = None
        if raw_list is not None:
            for u, v in raw_list:
                if not (isfinite(u) and isfinite(v)):
                    raise RuntimeError("UVs must be finite float2 values")
                raw_pairs.append((u, v))
        else:
            for v in raw_values:
                if len(v) != 2:
                    raise RuntimeError("UVs must be finite float2 values")
                u0, u1 = float(v[0]), float(v[1])
                if not (isfinite(u0) and isfinite(u1)):
                    raise RuntimeError("UVs must be finite float2 values")
                raw_pairs.append((u0, u1))

    if idx_attr is not None and idx_attr.has_authored_default and not idx_attr.is_default_blocked:
        uv_indices = _to_int_list(idx_attr.get())
        n_raw = len(raw_pairs)
        if uv_indices and (min(uv_indices) < 0 or max(uv_indices) >= n_raw):
            raise RuntimeError(f"invalid UV cardinality/interpolation: {mode}")
        pairs = [raw_pairs[i] for i in uv_indices]
    else:
        pairs = raw_pairs

    if len(pairs) != expected[mode]:
        raise RuntimeError(f"invalid UV cardinality/interpolation: {mode}")
    if mode == "faceVarying":
        return pairs
    if mode == "vertex" or mode == "varying":
        return [pairs[vi] for vi in indices]
    if mode == "constant":
        return [pairs[0]] * len(indices)
    result = []
    extend = result.extend
    for fi, count in enumerate(counts):
        extend([pairs[fi]] * count)
    return result


def convert_lightusd(lightusd, src, out_obj, *, geometry_only, helpers, diffuse_only=False):
    """Run capture-mesh-convert using LightUSD with full OpenUSD parity."""
    TOOL_VERSION = helpers["TOOL_VERSION"]
    SUBDIVISION_POLICY = helpers["SUBDIVISION_POLICY"]
    SKIPPED_PURPOSES = helpers["SKIPPED_PURPOSES"]
    DEGENERATE_TOL = helpers["DEGENERATE_TOL"]
    _finite = helpers["_finite"]
    _file_digest = helpers["_file_digest"]
    face_validity = helpers["face_validity"]
    triangulate = helpers["triangulate"]
    sha256_bytes = helpers["sha256_bytes"]
    _GeometryOnly = helpers["_GeometryOnly"]

    src = Path(src)
    out_obj = Path(out_obj)
    if src.resolve() == out_obj.resolve():
        raise RuntimeError("output must not overwrite source")
    src_sha256, src_size = _file_digest(src)

    # Security boundary check BEFORE composing/opening external dependencies.
    layer_hashes, resolved_maps = check_asset_boundary(lightusd, src)

    # Generous bounded memory cap for large Mac rebuild USDZs (still under capture_convert's RLIMIT_AS).
    max_mem = max(512 * 1024 * 1024, src_size * 4)
    try:
        stage = lightusd.load(str(src), composed=True, preserve_native_instances=True, max_memory=max_mem)
    except Exception as exc:
        raise RuntimeError(f"could not open USD stage: {src}: {exc}") from exc

    mpu = stage.meters_per_unit
    up = str(stage.up_axis)
    if not (isinstance(mpu, (int, float)) and math.isfinite(mpu) and mpu > 0):
        raise RuntimeError(f"invalid metersPerUnit={mpu!r}: must be positive and finite")

    unsupported = []
    warnings = []
    skipped = []
    meshes = []
    # Header line 1 is filled once authored metadata keys are checked after traversal.
    lines = [f"# capture-mesh-convert {TOOL_VERSION} from {src.name}", ""]
    v_offset = 0
    vt_offset = 0
    materials = []
    artifacts = {}
    stem = safe_stem(out_obj)
    mtl_name = stem + ".mtl"

    def process_prim(prim, parent_purpose, parent_invisible, in_instance):
        nonlocal v_offset, vt_offset
        path = prim.path
        if prim.specifier != "def":
            return
        if not prim.active:
            skipped.append({"prim": path, "reason": "inactive"})
            return
        if in_instance:
            return
        if prim.metadata("instanceable") and _can_have_instances(*_file_key(src)):
            unsupported.append({
                "feature": "nativeInstancing",
                "prim": path,
                "detail": "instanced prims are not exported",
            })
            return

        ptype = prim.type_name
        purpose, invisible = parent_purpose, parent_invisible
        if ptype in IMAGEABLE_TYPES:
            purpose = str(authored_default(prim, "purpose") or purpose)
            invisible = invisible or str(authored_default(prim, "visibility")) == "invisible"

        if ptype == "PointInstancer":
            unsupported.append({"feature": "pointInstancer", "prim": path, "detail": "not exported"})
        elif ptype in GPRIM_TYPES and ptype != "Mesh":
            unsupported.append({"feature": "nonMeshGprim:" + ptype, "prim": path, "detail": "not exported"})
        elif ptype == "Mesh":
            if purpose in SKIPPED_PURPOSES:
                skipped.append({"prim": path, "reason": f"purpose={purpose}"})
            elif invisible:
                skipped.append({"prim": path, "reason": "invisible"})
            else:
                scheme_attr = prim.attribute("subdivisionScheme") if "subdivisionScheme" in prim.attributes else None
                scheme_authored = bool(scheme_attr is not None and scheme_attr.has_authored_default and not scheme_attr.is_default_blocked)
                scheme = str(scheme_attr.get()) if scheme_authored else "catmullClark"
                if scheme != "none":
                    unsupported.append({
                        "feature": "subdivision",
                        "prim": path,
                        "detail": f"subdivisionScheme={scheme} (authored={scheme_authored}); exported control cage only",
                    })
                for name in ("points", "faceVertexCounts", "faceVertexIndices", "holeIndices", "orientation", "subdivisionScheme"):
                    if name in prim.attributes and prim.attribute(name).has_timesamples:
                        feat = "animatedPoints" if name == "points" else "timeSampledTopology"
                        unsupported.append({
                            "feature": feat,
                            "prim": path,
                            "detail": f"{name} is time-sampled; default time used",
                        })
                anc = prim
                while anc is not None:
                    if has_time_varying_xform(anc):
                        unsupported.append({
                            "feature": "animatedTransform",
                            "prim": anc.path,
                            "detail": "default time used",
                        })
                    anc = anc.parent
                holes = set(_to_int_list(authored_default(prim, "holeIndices")))
                if holes:
                    unsupported.append({
                        "feature": "holeIndices",
                        "prim": path,
                        "detail": f"{len(holes)} hole face(s) omitted from OBJ",
                    })

                points = authored_default(prim, "points")
                if points is None:
                    points = []
                counts = _to_int_list(authored_default(prim, "faceVertexCounts"))
                indices = _to_int_list(authored_default(prim, "faceVertexIndices"))
                total_indices = sum(counts)
                if (counts and min(counts) < 0) or total_indices != len(indices):
                    raise RuntimeError(
                        f"{path}: invalid topology: faceVertexCounts sum {total_indices} != "
                        f"faceVertexIndices length {len(indices)}"
                    )
                n_points = len(points)
                if indices and (min(indices) < 0 or max(indices) >= n_points):
                    bad_idx = next(i for i in indices if i < 0 or i >= n_points)
                    raise RuntimeError(f"{path}: invalid topology: index {bad_idx} out of range for {n_points} points")

                material = None
                uv_name = "st"
                uvs = None
                try:
                    if geometry_only:
                        raise _GeometryOnly()
                    material = base_colour_lightusd(stage, prim, src, resolved_maps)
                    if material:
                        uv_name = material.get("uvPrimvar", "st")
                    uvs = uv_coordinates_lightusd(prim, uv_name, counts, indices, n_points)
                    if material and "png" in material and uvs is None:
                        raise RuntimeError(f"{path}: textured mesh missing UV primvar {uv_name}")
                    if material and material.get("textureWarnings"):
                        warnings.extend(f"{path}: {warning}" for warning in material["textureWarnings"])
                        if any(
                            mode == "black" and any(uv[axis] < 0 or uv[axis] > 1 for uv in uvs)
                            for axis, mode in enumerate(material["wrapModes"])
                        ):
                            unsupported.append({
                                "feature": "textureWrapping",
                                "prim": path,
                                "detail": "out-of-range UVs affected by " + "; ".join(material["textureWarnings"]),
                            })
                except _GeometryOnly:
                    material, uvs = None, None
                except UnsupportedTexture as exc:
                    unsupported.append({"feature": "baseColour", "prim": path, "detail": str(exc)})
                    material, uvs = None, None

                material_name = None
                if material:
                    material_name = "material_%d" % len(materials)
                    mtl = ["newmtl " + material_name, "Kd " + " ".join(map(str, material["colour"]))]
                    if "png" in material:
                        png_name = stem + "_basecolor_%d.png" % len(materials)
                        artifacts[png_name] = material.pop("png")
                        mtl.append("map_Kd -clamp %s %s" % ("on" if material["clamp"] else "off", png_name))
                        material["textureOutput"] = png_name
                        maps, map_warnings = ([], []) if diffuse_only else surface_maps_lightusd(stage, prim, src, resolved_maps, uv_name)
                        warnings.extend(f"{path}: {warning}" for warning in map_warnings)
                        material["surfaceMaps"] = []
                        for surface_map in maps:
                            map_name = stem + "_%s_%d.png" % (surface_map["role"], len(materials))
                            artifacts[map_name] = surface_map.pop("png")
                            material["surfaceMaps"].append({**surface_map, "textureOutput": map_name})
                    materials.append((mtl, material))

                m = world_transform(prim)
                m00, m01, m02, m03 = m[0][0], m[0][1], m[0][2], m[0][3]
                m10, m11, m12, m13 = m[1][0], m[1][1], m[1][2], m[1][3]
                m20, m21, m22, m23 = m[2][0], m[2][1], m[2][2], m[2][3]
                m30, m31, m32, m33 = m[3][0], m[3][1], m[3][2], m[3][3]
                if not _finite(m00, m01, m02, m03, m10, m11, m12, m13,
                               m20, m21, m22, m23, m30, m31, m32, m33):
                    raise RuntimeError(f"{path}: non-finite composed transform")
                det = _det3(m00, m01, m02, m10, m11, m12, m20, m21, m22)
                left = authored_default(prim, "orientation") == "leftHanded"
                flip = (det < 0) != left
                lines.append(f"o {prim.name}")
                is_affine = (m03 == 0.0 and m13 == 0.0 and m23 == 0.0 and m33 == 1.0)
                isfinite = math.isfinite
                if not n_points:
                    world = []
                elif is_affine:
                    try:
                        raw_pts = memoryview(points).tolist()
                    except (TypeError, NotImplementedError, ValueError):
                        raw_pts = [(p[0], p[1], p[2]) for p in points]
                    world = []
                    w_append = world.append
                    l_append = lines.append
                    for x, y, z in raw_pts:
                        if not (isfinite(x) and isfinite(y) and isfinite(z)):
                            raise RuntimeError(f"{path}: non-finite point {(x, y, z)}")
                        wx = x * m00 + y * m10 + z * m20 + m30
                        wy = x * m01 + y * m11 + z * m21 + m31
                        wz = x * m02 + y * m12 + z * m22 + m32
                        if not (isfinite(wx) and isfinite(wy) and isfinite(wz)):
                            raise RuntimeError(f"{path}: non-finite transformed point")
                        w_append((wx, wy, wz))
                        l_append(f"v {wx!r} {wy!r} {wz!r}")
                else:
                    world = []
                    for p in points:
                        x, y, z = float(p[0]), float(p[1]), float(p[2])
                        if not (isfinite(x) and isfinite(y) and isfinite(z)):
                            raise RuntimeError(f"{path}: non-finite point {(x, y, z)}")
                        wx, wy, wz = _transform_point_proj(m, x, y, z)
                        if not (isfinite(wx) and isfinite(wy) and isfinite(wz)):
                            raise RuntimeError(f"{path}: non-finite transformed point")
                        world.append((wx, wy, wz))
                        lines.append(f"v {wx!r} {wy!r} {wz!r}")
                if uvs is not None:
                    lines.extend(f"vt {u!r} {v!r}" for u, v in uvs)
                if material_name or materials:
                    lines.append("usemtl " + (material_name or "unbound"))
                rejected = 0
                reasons = []
                triangles = 0
                k = 0
                written = 0
                has_holes = bool(holes)
                has_uvs = uvs is not None
                v_base = 1 + v_offset
                vt_base = 1 + vt_offset
                l_append = lines.append
                sqrt = math.sqrt
                for fi, c in enumerate(counts):
                    corner = k
                    k += c
                    if has_holes and fi in holes:
                        continue
                    if c == 3:
                        i0 = indices[corner]
                        i1 = indices[corner + 1]
                        i2 = indices[corner + 2]
                        x0, y0, z0 = world[i0]
                        x1, y1, z1 = world[i1]
                        x2, y2, z2 = world[i2]
                        if x0 < x1:
                            min_x, max_x = x0, x1
                        else:
                            min_x, max_x = x1, x0
                        if x2 < min_x:
                            min_x = x2
                        elif x2 > max_x:
                            max_x = x2
                        ext = max_x - min_x

                        if y0 < y1:
                            min_y, max_y = y0, y1
                        else:
                            min_y, max_y = y1, y0
                        if y2 < min_y:
                            min_y = y2
                        elif y2 > max_y:
                            max_y = y2
                        dy = max_y - min_y
                        if dy > ext:
                            ext = dy

                        if z0 < z1:
                            min_z, max_z = z0, z1
                        else:
                            min_z, max_z = z1, z0
                        if z2 < min_z:
                            min_z = z2
                        elif z2 > max_z:
                            max_z = z2
                        dz = max_z - min_z
                        if dz > ext:
                            ext = dz

                        if not (ext > 0.0 and isfinite(ext)):
                            rejected += 1
                            if len(reasons) < 10:
                                reasons.append(f"face {fi}: zero extent")
                            continue
                        ax = x1 - x0
                        ay = y1 - y0
                        az = z1 - z0
                        bx = x2 - x0
                        by = y2 - y0
                        bz = z2 - z0
                        nx = ay * bz - az * by
                        ny = az * bx - ax * bz
                        nz = ax * by - ay * bx
                        if sqrt(nx * nx + ny * ny + nz * nz) <= DEGENERATE_TOL * ext * ext:
                            rejected += 1
                            if len(reasons) < 10:
                                reasons.append(f"face {fi}: degenerate (zero area / collinear)")
                            continue
                        if has_uvs:
                            t0 = corner + vt_base
                            if flip:
                                l_append(f"f {i2 + v_base}/{t0 + 2} {i1 + v_base}/{t0 + 1} {i0 + v_base}/{t0}")
                            else:
                                l_append(f"f {i0 + v_base}/{t0} {i1 + v_base}/{t0 + 1} {i2 + v_base}/{t0 + 2}")
                        else:
                            if flip:
                                l_append(f"f {i2 + v_base} {i1 + v_base} {i0 + v_base}")
                            else:
                                l_append(f"f {i0 + v_base} {i1 + v_base} {i2 + v_base}")
                        triangles += 1
                        written += 1
                        continue
                    if c < 3:
                        warnings.append(f"{path}: degenerate face with {c} vertices skipped")
                        continue
                    face = indices[corner:k]
                    fpts = [world[i] for i in face]
                    reason = face_validity(fpts)
                    tris = None if reason else triangulate(fpts, _validated=True)
                    if tris is None:
                        rejected += 1
                        if len(reasons) < 10:
                            reasons.append(f"face {fi}: {reason or 'not ear-clippable (self-intersecting?)'}")
                        continue
                    for tri in tris:
                        if flip:
                            tri = tri[::-1]
                        if has_uvs:
                            l_append(
                                f"f {face[tri[0]] + v_base}/{corner + tri[0] + vt_base} "
                                f"{face[tri[1]] + v_base}/{corner + tri[1] + vt_base} "
                                f"{face[tri[2]] + v_base}/{corner + tri[2] + vt_base}"
                            )
                        else:
                            l_append(f"f {face[tri[0]] + v_base} {face[tri[1]] + v_base} {face[tri[2]] + v_base}")
                        triangles += 1
                    written += 1
                if rejected:
                    unsupported.append({
                        "feature": "untriangulatablePolygon",
                        "prim": path,
                        "detail": f"{rejected} invalid face(s) not emitted: " + "; ".join(reasons[:10]),
                    })
                v_offset += n_points
                if uvs is not None:
                    vt_offset += len(uvs)
                meshes.append({
                    "prim": path,
                    "points": n_points,
                    "faces": written,
                    "triangles": triangles,
                    "rejectedFaces": rejected,
                    "authoredFaces": len(counts),
                    "holeFacesOmitted": len(holes),
                    "purpose": purpose,
                    "worldDeterminant": det,
                    "authoredOrientation": "leftHanded" if left else "rightHanded",
                    "windingFlipped": flip,
                    "subdivisionScheme": str(scheme),
                    "subdivisionSchemeAuthored": scheme_authored,
                    "uvPrimvar": uv_name if uvs is not None else None,
                    "uvCorners": len(uvs) if uvs is not None else 0,
                    "material": material_name,
                })

        for child in prim.children:
            process_prim(child, purpose, invisible, False)

    for rp in stage.root_prims:
        process_prim(rp, "default", False, False)

    authored_keys = stage_authored_metadata_keys(stage)
    stage.close()
    units_authored = "metersPerUnit" in authored_keys
    up_authored = "upAxis" in authored_keys
    lines[1] = f"# native stage units; metersPerUnit={mpu!r} (authored={units_authored}); upAxis={up} (authored={up_authored})"

    if not meshes:
        raise RuntimeError("no exportable meshes found")
    if materials:
        lines.insert(2, "mtllib " + mtl_name)
        artifacts[mtl_name] = (
            "newmtl unbound\nKd 0.18 0.18 0.18\n\n"
            + "\n\n".join("\n".join(mtl) for mtl, _ in materials) + "\n"
        ).encode()
    obj_bytes = ("\n".join(lines) + "\n").encode()
    if out_obj.name in artifacts or any((out_obj.parent / name).resolve() == src.resolve() for name in artifacts):
        raise RuntimeError("output artifact collision")
    artifacts[out_obj.name] = obj_bytes
    outputs = [
        {"path": name, "sha256": sha256_bytes(data), "bytes": len(data)}
        for name, data in sorted(artifacts.items())
    ]
    for name, data in artifacts.items():
        (out_obj.parent / name).write_bytes(data)
    metric_qualified = bool(units_authored and not unsupported)
    return {
        "tool": "capture-mesh-convert",
        "toolVersion": TOOL_VERSION,
        "usdVersion": f"lightusd-{getattr(lightusd, '__version__', 'unknown')}",
        "contributingLayers": layer_hashes,
        "outputs": outputs,
        "materials": [desc for _, desc in materials],
        "source": {"path": src.name, "sha256": src_sha256, "bytes": src_size},
        "output": {
            "path": Path(out_obj).name,
            "format": "obj",
            "sha256": sha256_bytes(obj_bytes),
            "bytes": len(obj_bytes),
        },
        "metersPerUnit": mpu,
        "unitsAuthored": units_authored,
        "upAxis": str(up),
        "upAxisAuthored": up_authored,
        "outputBasis": {
            "coordinates": "world",
            "units": "native stage units (unrescaled)",
            "metersPerUnit": mpu,
            "upAxis": str(up),
            "handedness": "right",
            "winding": "counter-clockwise front faces",
            "faces": "triangles (ear clipping on face plane)",
        },
        "metricQualified": metric_qualified,
        "geometryOnly": bool(geometry_only),
        "metricQualifiedReason": None if metric_qualified else (
            "metersPerUnit not authored (default used)" if not units_authored else "unsupported features present"
        ),
        "subdivisionPolicy": SUBDIVISION_POLICY,
        "skippedPurposes": list(SKIPPED_PURPOSES),
        "skippedPrims": skipped,
        "unsupportedFeatures": unsupported,
        "warnings": warnings,
        "meshes": meshes,
        "provesCompleteCapture": False,
        "provesPhysicalFit": False,
    }
