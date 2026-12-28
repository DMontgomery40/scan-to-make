import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[3]
SCRIPT = REPO / 'scripts/package_size_limits.py'
spec = importlib.util.spec_from_file_location('package_size_limits', SCRIPT)
module = importlib.util.module_from_spec(spec)
sys.modules['package_size_limits'] = module
spec.loader.exec_module(module)


class PackageSizeLimitTests(unittest.TestCase):
    def test_directory_under_limit_passes_and_skips_symlinks(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            pkg = root / 'pkg'
            pkg.mkdir()
            (pkg / 'a.bin').write_bytes(b'a' * 100)
            outside = root / 'outside.bin'
            outside.write_bytes(b'x' * 10_000)
            (pkg / 'link').symlink_to(outside)
            limits = {'sample': module.SizeLimit(max_bytes=500, max_files=2)}
            total, count = module.check_target('sample', pkg, limits=limits)
            self.assertEqual((total, count), (100, 1))

    def test_byte_limit_violation_reports_largest_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            pkg = Path(temporary)
            (pkg / 'big.bin').write_bytes(b'b' * 2_000)
            (pkg / 'small.bin').write_bytes(b's' * 100)
            limits = {'sample': module.SizeLimit(max_bytes=1_000, max_files=10)}
            with self.assertRaisesRegex(ValueError, r'exceeds limit[\s\S]*big\.bin'):
                module.check_target('sample', pkg, limits=limits)

    def test_file_count_violation_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            pkg = Path(temporary)
            for i in range(4):
                (pkg / f'f{i}.txt').write_text('ok')
            limits = {'sample': module.SizeLimit(max_bytes=10_000, max_files=3)}
            with self.assertRaisesRegex(ValueError, r'file count 4 exceeds limit 3'):
                module.check_target('sample', pkg, limits=limits)

    def test_cli_checks_single_file_and_exits_nonzero_on_missing(self):
        with tempfile.TemporaryDirectory() as temporary:
            artifact = Path(temporary) / 'app.apk'
            artifact.write_bytes(b'z' * 1024)
            ok = subprocess.run(
                [sys.executable, str(SCRIPT), 'android-apk', str(artifact)],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertIn('Size limit ok (android-apk)', ok.stdout)
            missing = subprocess.run(
                [sys.executable, str(SCRIPT), 'android-apk', str(Path(temporary) / 'missing.apk')],
                capture_output=True, text=True, check=False,
            )
            self.assertNotEqual(missing.returncode, 0)
            self.assertIn('REFUSED:', missing.stderr)


if __name__ == '__main__':
    unittest.main()
