#!/usr/bin/env python3
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
from convert import convert  # noqa: E402
from make_fixtures import make_all  # noqa: E402

REPO = HERE.parents[1]
FIT006 = REPO / "tools" / "capture-fit-eval" / "evaluate.py"


def decode_obj(path):
    """Independent OBJ decoder (no pxr): returns vertices, faces (0-based)."""
    verts, faces = [], []
    for line in Path(path).read_text().splitlines():
        parts = line.split()
        if not parts:
            continue
        if parts[0] == "v":
            verts.append(tuple(float(x) for x in parts[1:4]))
        elif parts[0] == "f":
            faces.append([int(p.split("/")[0]) - 1 for p in parts[1:]])
    return verts, faces


def bounds(verts, idx=None):
    vs = [verts[i] for i in idx] if idx is not None else verts
    return ([min(v[k] for v in vs) for k in range(3)], [max(v[k] for v in vs) for k in range(3)])


def signed_volume(verts, faces):
    vol = 0.0
    for f in faces:
        a = verts[f[0]]
        for i in range(1, len(f) - 1):
            b, c = verts[f[i]], verts[f[i + 1]]
            vol += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0])
                    + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6.0
    return vol


class ConvertTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.dir = Path(cls.tmp.name)
        cls.fx = make_all(cls.dir / "fx")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def run_fx(self, name):
        out = self.dir / f"{name}.obj"
        report = convert(self.fx[name], out)
        return report, out

    def assertBounds(self, got, lo, hi):
        for g, e in zip(got[0] + got[1], lo + hi):
            self.assertAlmostEqual(g, e, places=5)

    def test_fixtures_are_binary_usdc_packages(self):
        for name, p in self.fx.items():
            with zipfile.ZipFile(p) as z:
                first = z.infolist()[0]
                self.assertTrue(first.filename.endswith(".usdc"), name)
                self.assertEqual(z.read(first)[:8], b"PXR-USDC", name)

    def test_nested_multi_bounds_and_report(self):
        r, out = self.run_fx("nested_multi")
        v, f = decode_obj(out)
        self.assertEqual(len(v), 16)
        self.assertEqual(len(f), 24)
        self.assertTrue(all(len(x) == 3 for x in f))
        self.assertBounds(bounds(v, range(0, 8)), [0, 20, 0], [3, 22, 2])
        self.assertBounds(bounds(v, range(8, 16)), [100, 0, 0], [101, 2, 3])
        self.assertAlmostEqual(signed_volume(v, f[:12]), 12.0, places=5)  # 1*2*3 scaled x2
        self.assertAlmostEqual(signed_volume(v, f[12:]), 6.0, places=5)
        self.assertEqual([m["triangles"] for m in r["meshes"]], [12, 12])
        self.assertTrue(r["unitsAuthored"])
        self.assertEqual(r["metersPerUnit"], 0.01)
        self.assertEqual(r["upAxis"], "Z")
        self.assertTrue(r["metricQualified"])
        self.assertEqual(r["source"]["sha256"], hashlib.sha256(self.fx["nested_multi"].read_bytes()).hexdigest())
        self.assertEqual(r["output"]["sha256"], hashlib.sha256(out.read_bytes()).hexdigest())
        self.assertFalse(r["provesPhysicalFit"])

    def test_reflection_flips_winding(self):
        r, out = self.run_fx("reflected")
        v, f = decode_obj(out)
        self.assertBounds(bounds(v), [-1, 0, 0], [0, 2, 3])
        self.assertAlmostEqual(signed_volume(v, f), 6.0, places=5)
        self.assertTrue(r["meshes"][0]["windingFlipped"])
        self.assertLess(r["meshes"][0]["worldDeterminant"], 0)

    def test_no_units_is_not_metric(self):
        r, out = self.run_fx("no_units")
        self.assertFalse(r["unitsAuthored"])
        self.assertFalse(r["upAxisAuthored"])
        self.assertFalse(r["metricQualified"])
        self.assertEqual(r["metersPerUnit"], 0.01)  # USD fallback, reported not trusted
        self.assertBounds(bounds(decode_obj(out)[0]), [0, 0, 0], [1, 2, 3])

    def test_subdivision_reported_unsupported(self):
        r, _ = self.run_fx("subdiv")
        self.assertTrue(r["unitsAuthored"])
        self.assertFalse(r["metricQualified"])
        self.assertEqual(r["unsupportedFeatures"][0]["feature"], "subdivision")

    def test_unauthored_subdivision_is_catmull_clark_not_qualified(self):
        r, out = self.run_fx("unauthored_subdiv")
        self.assertFalse(r["metricQualified"])
        self.assertEqual([u["feature"] for u in r["unsupportedFeatures"]], ["subdivision"])
        self.assertFalse(r["meshes"][0]["subdivisionSchemeAuthored"])
        self.assertEqual(r["meshes"][0]["subdivisionScheme"], "catmullClark")
        self.assertIn("explicit-none-only", r["subdivisionPolicy"])

    def test_authored_subdivision_cli_exit_4(self):
        r, _ = self.run_fx("subdiv")
        self.assertTrue(r["meshes"][0]["subdivisionSchemeAuthored"])
        res = subprocess.run([sys.executable, str(HERE / "convert.py"), str(self.fx["subdiv"]),
                              "--out", str(self.dir / "s.obj")], capture_output=True)
        self.assertEqual(res.returncode, 4)

    def test_holes_flagged_and_omitted_degenerate_not_counted(self):
        r, out = self.run_fx("holes")
        v, f = decode_obj(out)
        self.assertEqual(len(f), 12)
        self.assertTrue(all(len(x) == 3 for x in f))
        self.assertFalse(r["metricQualified"])
        self.assertIn("holeIndices", [u["feature"] for u in r["unsupportedFeatures"]])
        m = r["meshes"][0]
        self.assertEqual((m["faces"], m["authoredFaces"], m["holeFacesOmitted"]), (6, 8, 1))
        self.assertAlmostEqual(signed_volume(v, f), 6.0, places=5)

    def test_purpose_and_inactive_skipped(self):
        r, out = self.run_fx("purpose")
        v, _ = decode_obj(out)
        self.assertBounds(bounds(v), [0, 0, 0], [1, 2, 3])
        reasons = {s["prim"]: s["reason"] for s in r["skippedPrims"]}
        self.assertEqual(reasons, {"/P_guide": "purpose=guide", "/P_proxy": "purpose=proxy",
                                   "/P_render": "purpose=render", "/Inactive": "inactive"})
        self.assertTrue(r["metricQualified"])

    def _convert_children(self, root, child_type, child, mesh=""):
        """Convert Root (an Xform) > Child > a triangle M, each with these properties; return the report and the OBJ's UVs."""
        src = self.dir / "nested.usda"
        src.write_text(f"""#usda 1.0
(
    metersPerUnit = 1
)
def Mesh "Always"
{{
point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
int[] faceVertexCounts = [3]
int[] faceVertexIndices = [0, 1, 2]
uniform token subdivisionScheme = "none"
}}
def Xform "Root"
{{
{root}
def {child_type} "Child"
{{
{child}
def Mesh "M"
{{
{mesh}
point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
int[] faceVertexCounts = [3]
int[] faceVertexIndices = [0, 1, 2]
uniform token subdivisionScheme = "none"
}}
}}
}}
""")
        out = self.dir / "nested.obj"
        report = convert(src, out)
        return report, [tuple(map(float, line.split()[1:])) for line in out.read_text().splitlines() if line.startswith("vt ")]

    def test_purpose_and_visibility_inherit_as_in_openusd(self):
        purpose = 'uniform token purpose = "{}"'.format
        invisible = 'token visibility = "invisible"'
        cases = [  # root, child type, child, mesh, why the mesh is skipped (None: exported)
            (purpose("guide"), "Xform", "", "", "purpose=guide"),
            (purpose("guide"), "Xform", "", purpose("default"), None),
            (purpose("guide"), "Xform", purpose("default"), "", None),
            (purpose("guide"), "Xform", purpose("proxy"), "", "purpose=proxy"),
            (purpose("guide"), "", purpose("default"), "", "purpose=guide"),
            ("", "", purpose("proxy"), "", None),
            ("", "Scope", purpose("proxy"), "", "purpose=proxy"),
            ("", "Xform", invisible, 'token visibility = "inherited"', "invisible"),
            ("", "", invisible, "", None),
        ]
        for root, child_type, child, mesh, reason in cases:
            with self.subTest(root=root, child_type=child_type, child=child, mesh=mesh):
                report, _ = self._convert_children(root, child_type, child, mesh)
                self.assertEqual(report["skippedPrims"], [{"prim": "/Root/Child/M", "reason": reason}] if reason else [])
                self.assertEqual(len(report["meshes"]), 1 if reason else 2)

    def test_only_constant_uvs_inherit(self):
        def uv(values, interpolation):
            return f'texCoord2f[] primvars:st = {values} (interpolation = "{interpolation}")'
        constant, vertex = uv([(.5, .25)], "constant"), uv([(0, 0), (1, 0), (0, 1)], "vertex")
        cases = [  # root, child, mesh, the mesh's UVs
            (constant, "", "", [(.5, .25)] * 3),
            (vertex, "", "", []),
            (constant, vertex, "", []),
            (constant, "texCoord2f[] primvars:st = None", "texCoord2f[] primvars:st", [(.5, .25)] * 3),
            (constant, "", vertex, [(0, 0), (1, 0), (0, 1)]),
        ]
        for root, child, mesh, expected in cases:
            with self.subTest(root=root, child=child, mesh=mesh):
                self.assertEqual(self._convert_children(root, "Xform", child, mesh)[1], expected)

    def test_instanceable_means_nothing_in_a_file_that_composes_nothing(self):
        mesh = """def Mesh "M"
{
point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
int[] faceVertexCounts = [3]
int[] faceVertexIndices = [0, 1, 2]
uniform token subdivisionScheme = "none"
}"""
        for arc, instance in (("", False), ("prepend references = </Source>", True), ("prepend inherits = </Source>", True)):
            with self.subTest(arc=arc):
                src = self.dir / "instanceable.usda"
                src.write_text(f"""#usda 1.0
(
    metersPerUnit = 1
)
def Xform "Source"
{{
{mesh}
}}
def Xform "I" (
    instanceable = true
    {arc}
)
{{
{mesh}
}}
""")
                report = convert(src, self.dir / "instanceable.obj")
                self.assertEqual([m["prim"] for m in report["meshes"]], ["/Source/M"] + ([] if instance else ["/I/M"]))
                self.assertEqual([u["feature"] for u in report["unsupportedFeatures"]], ["nativeInstancing"] if instance else [])

    def test_every_shape_that_is_not_a_mesh_is_reported(self):
        for kind in ("Cube", "Volume", "HermiteCurves", "ParticleField3DGaussianSplat"):
            with self.subTest(kind=kind):
                report, _ = self._convert_children("", kind, "")
                self.assertEqual([u["feature"] for u in report["unsupportedFeatures"]], ["nonMeshGprim:" + kind])
                self.assertFalse(report["metricQualified"])

    def test_time_sampled_topology_flagged(self):
        r, _ = self.run_fx("animated_topology")
        self.assertFalse(r["metricQualified"])
        self.assertIn("timeSampledTopology", [u["feature"] for u in r["unsupportedFeatures"]])

    def test_transform_ops_match_openusd(self):
        # Expected positions of the point (1, 2, 3), taken from OpenUSD 26.8's ComputeLocalToWorldTransform.
        sampled = "%s.timeSamples = { 0: %s, 10: %s }"
        cases = {
            "single-axis": ([("double", "translateX", "3"), ("float", "scaleZ", "2")], (4.0, 2.0, 6.0)),
            "rotate-order": ([("float3", "rotateZYX", "(90, 0, 90)")], (-2.0, -3.0, 1.0)),
            "non-unit-orient": ([("quatf", "orient", "(0, 0, 0, 5)")], (-1.0, -2.0, 3.0)),
        }
        for name, (ops, expected) in cases.items():
            for animated in (False, True):
                with self.subTest(name, animated=animated):
                    lines = []
                    for kind, op, value in ops:
                        lines.append(f"{kind} xformOp:{op} = {value}")
                        if animated:
                            lines.append(sampled % (f"{kind} xformOp:{op}", value, value))
                    order = ", ".join(f'"xformOp:{op}"' for _, op, _ in ops)
                    result, points = self._convert_ops("\n".join(lines), order)
                    self.assertEqual(result["metricQualified"], not animated)
                    for got, want in zip(points[0], expected):
                        self.assertAlmostEqual(got, want, places=6)

    def test_transform_edge_rules(self):
        move = "double3 xformOp:translate = (5, 0, 0)\nfloat3 xformOp:scale = (2, 2, 2)"
        _, points = self._convert_ops(move, '"xformOp:scale", "!resetXformStack!", "xformOp:translate"')
        self.assertEqual(points[0], (6.0, 2.0, 3.0))
        # An op next to its own inverse cancels, even when it could not be inverted alone.
        flat = "float3 xformOp:scale = (1, 0, 1)"
        _, points = self._convert_ops(flat, '"xformOp:scale", "!invert!xformOp:scale"')
        self.assertEqual(points[0], (1.0, 2.0, 3.0))
        # One time sample cannot vary, so the scan keeps its metric qualification.
        still = "double3 xformOp:translate = (5, 0, 0)\ndouble3 xformOp:translate.timeSamples = { 0: (9, 9, 9) }"
        result, points = self._convert_ops(still, '"xformOp:translate"')
        self.assertTrue(result["metricQualified"])
        self.assertEqual(points[0], (6.0, 2.0, 3.0))
        # A Scope has no transform.
        _, points = self._convert_ops("double3 xformOp:translate = (5, 0, 0)", '"xformOp:translate"', parent="Scope")
        self.assertEqual(points[0], (1.0, 2.0, 3.0))

    def test_transforms_it_cannot_evaluate_are_refused(self):
        for ops, order in (("float3 xformOp:shear = (1, 2, 3)", '"xformOp:shear"'),
                           ("", '"xformOp:translate"'),
                           ("float3 xformOp:scale = (1, 0, 1)", '"!invert!xformOp:scale"')):
            with self.subTest(order), self.assertRaises(RuntimeError):
                self._convert_ops(ops, order)

    def test_a_package_too_big_for_lightusds_report_is_checked_from_its_outline(self):
        # The real threshold is 512 MB; lowering it sends the ordinary fixtures the same way.
        import lightusd
        import usd_lightusd
        for name in ("two_layer", "nested_multi", "external_ref", "missing_ref"):
            with self.subTest(name):
                results = []
                for limit in (usd_lightusd.REPORT_MAX_BYTES, 0):
                    with mock.patch.object(usd_lightusd, "REPORT_MAX_BYTES", limit), \
                         mock.patch.object(usd_lightusd, "_package_outline", wraps=usd_lightusd._package_outline) as outline:
                        try:
                            results.append(usd_lightusd.check_asset_boundary(lightusd, self.fx[name]))
                        except RuntimeError as refusal:
                            results.append(str(refusal))
                        self.assertEqual(outline.called, limit == 0)
                self.assertEqual(results[0], results[1])

    def test_both_tools_ship_the_same_transform_code(self):
        other = HERE.parent / "linux-reconstruct" / "usd_xform.py"
        self.assertEqual((HERE / "usd_xform.py").read_bytes(), other.read_bytes())

    def _convert_ops(self, ops, order, parent="Xform"):
        """Convert one triangle whose parent has these xformOps; return the report and the OBJ's points."""
        src = self.dir / "ops.usda"
        src.write_text(f"""#usda 1.0
(
    defaultPrim = "Root"
    metersPerUnit = 1
    upAxis = "Y"
)
def {parent} "Root"
{{
{ops}
uniform token[] xformOpOrder = [{order}]
def Mesh "M"
{{
point3f[] points = [(1, 2, 3), (2, 2, 3), (1, 3, 3)]
int[] faceVertexCounts = [3]
int[] faceVertexIndices = [0, 1, 2]
uniform token subdivisionScheme = "none"
}}
}}
""")
        out = self.dir / "ops.obj"
        result = convert(src, out)
        return result, [tuple(map(float, line.split()[1:])) for line in out.read_text().splitlines() if line.startswith("v ")]

    def test_exit_2_missing_pxr_and_missing_input(self):
        fake = self.dir / "nousd"
        for pkg in ("pxr", "lightusd"):
            (fake / pkg).mkdir(parents=True, exist_ok=True)
            (fake / pkg / "__init__.py").write_text(f"raise ImportError('simulated missing {pkg}')\n")
        env = dict(os.environ, PYTHONPATH=str(fake))
        res = subprocess.run([sys.executable, str(HERE / "convert.py"), str(self.fx["reflected"]),
                              "--out", str(self.dir / "x.obj")], capture_output=True, text=True, env=env)
        self.assertEqual(res.returncode, 2)
        self.assertIn("USD runtime unavailable", res.stderr)
        res = subprocess.run([sys.executable, str(HERE / "convert.py"), str(self.dir / "nope.usdz"),
                              "--out", str(self.dir / "y.obj")], capture_output=True, text=True)
        self.assertEqual(res.returncode, 2)

    def assertRejected(self, name, msg):
        out = self.dir / f"rej_{name}.obj"
        with self.assertRaisesRegex(RuntimeError, msg):
            convert(self.fx[name], out)
        self.assertFalse(out.exists(), "no output may be written on rejection")
        res = subprocess.run([sys.executable, str(HERE / "convert.py"), str(self.fx[name]), "--out", str(out)],
                             capture_output=True, text=True)
        self.assertEqual(res.returncode, 2)
        self.assertFalse(out.exists())

    def test_reject_nan_point(self):
        self.assertRejected("nan_point", "non-finite point")

    def test_reject_out_of_range_index(self):
        self.assertRejected("bad_index", "index 99 out of range for 4 points")

    def test_reject_zero_meters_per_unit(self):
        self.assertRejected("zero_mpu", "invalid metersPerUnit")

    def test_reject_external_reference(self):
        self.assertRejected("external_ref", "asset boundary: dependency outside")

    def test_reject_unresolved_reference(self):
        self.assertRejected("missing_ref", "asset boundary: unresolved")

    def test_contributing_layers_hashed(self):
        r, _ = self.run_fx("reflected")
        with zipfile.ZipFile(self.fx["reflected"]) as z:
            data = z.read("reflected.usdc")
        self.assertEqual(r["contributingLayers"],
                         [{"identifier": "reflected.usdc", "sha256": hashlib.sha256(data).hexdigest(),
                           "bytes": len(data)}])

    def test_concave_triangulation_invents_no_faces(self):
        from make_fixtures import CONCAVE
        r, out = self.run_fx("concave")
        v, f = decode_obj(out)
        self.assertTrue(r["metricQualified"])
        self.assertEqual(len(f), 4)  # n - 2
        self.assertTrue(all(len(x) == 3 for x in f))
        poly = [(float(x), float(y)) for x, y in CONCAVE]
        self.assertTrue(all(p[2] == 0.0 for p in v))

        def area2(a, b, c):
            return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])

        def inside(pt):
            hit = False
            for i in range(len(poly)):
                (x1, y1), (x2, y2) = poly[i], poly[(i + 1) % len(poly)]
                if (y1 > pt[1]) != (y2 > pt[1]) and pt[0] < x1 + (pt[1] - y1) * (x2 - x1) / (y2 - y1):
                    hit = not hit
            return hit

        total = 0.0
        for tri in f:
            a, b, c = (v[i][:2] for i in tri)
            self.assertGreater(area2(a, b, c), 0)  # CCW, non-degenerate
            total += area2(a, b, c) / 2
            for w in ((1, 1, 1), (4, 1, 1), (1, 4, 1), (1, 1, 4)):
                s = sum(w)
                pt = ((a[0] * w[0] + b[0] * w[1] + c[0] * w[2]) / s, (a[1] * w[0] + b[1] * w[1] + c[1] * w[2]) / s)
                self.assertTrue(inside(pt), (tri, pt))
        self.assertAlmostEqual(total, 3.0, places=9)

    def test_two_layer_package_converts_and_hashes_both(self):
        r, out = self.run_fx("two_layer")
        with zipfile.ZipFile(self.fx["two_layer"]) as z:
            names = [i.filename for i in z.infolist()]
            blobs = {n: z.read(n) for n in names}
        self.assertEqual(sorted(names), ["mesh.usdc", "root.usdc"])
        self.assertTrue(all(b[:8] == b"PXR-USDC" for b in blobs.values()))
        self.assertEqual(r["contributingLayers"],
                         [{"identifier": n, "sha256": hashlib.sha256(blobs[n]).hexdigest(), "bytes": len(blobs[n])}
                          for n in sorted(names)])
        self.assertTrue(r["metricQualified"])
        self.assertBounds(bounds(decode_obj(out)[0]), [5, 0, 0], [6, 2, 3])

    def assertInvalidFace(self, name, reason):
        r, out = self.run_fx(name)
        self.assertFalse(r["metricQualified"])
        feats = [u for u in r["unsupportedFeatures"] if u["feature"] == "untriangulatablePolygon"]
        self.assertEqual(len(feats), 1)
        self.assertIn(reason, feats[0]["detail"])
        self.assertEqual(decode_obj(out)[1], [])
        self.assertEqual(r["meshes"][0]["rejectedFaces"], 1)

    def test_nonplanar_quad_rejected(self):
        self.assertInvalidFace("nonplanar_quad", "nonplanar")

    def test_collinear_triangle_rejected(self):
        self.assertInvalidFace("collinear_tri", "degenerate")

    def test_cli_exit_codes(self):
        cli = [sys.executable, str(HERE / "convert.py")]
        ok = subprocess.run(cli + [str(self.fx["reflected"]), "--out", str(self.dir / "c.obj"),
                                   "--report", str(self.dir / "c.json")])
        self.assertEqual(ok.returncode, 0)
        self.assertIn("sha256", json.loads((self.dir / "c.json").read_text())["source"])
        nu = subprocess.run(cli + [str(self.fx["no_units"]), "--out", str(self.dir / "d.obj")],
                            capture_output=True)
        self.assertEqual(nu.returncode, 4)

    def test_fit006_accepts_output(self):
        _, out = self.run_fx("reflected")  # metersPerUnit 0.01 -> declare cm
        res = subprocess.run([sys.executable, str(FIT006), "evaluate", str(out), "--units", "cm",
                              "--held-out", "x=10", "--held-out", "y=20", "--held-out", "z=30", "--json"],
                             capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)


if __name__ == "__main__":
    unittest.main()
