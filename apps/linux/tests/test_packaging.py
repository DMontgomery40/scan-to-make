import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('materialize', Path(__file__).parents[1] / 'scripts/materialize-resources.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class ResourceTests(unittest.TestCase):
    def test_nested_workspace_dependencies_and_cli_survive_relocation(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source, out = root/'prepared', root/'packaged'
            for name in ['services/companion/node_modules', 'services/project/node_modules', 'packages/contracts', 'node/bin', 'node/lib/npm/bin']:
                (source/name).mkdir(parents=True, exist_ok=True)
            (source/'packages/contracts/index.js').write_text('contract')
            (source/'services/project/index.js').write_text('project')
            (source/'services/project/node_modules/contracts').symlink_to('../../../packages/contracts')
            (source/'services/companion/node_modules/project').symlink_to('../../project')
            cli = source/'node/lib/npm/bin/npm-cli'
            cli.write_text('#!/bin/sh\nprintf "package-relative-ok:%s" "$1"\n')
            cli.chmod(0o755)
            (source/'node/bin/npm').symlink_to('../lib/npm/bin/npm-cli')
            module.materialize(source, out)
            moved = root/'relocated';out.rename(moved)
            self.assertEqual((moved/'services/companion/node_modules/project/node_modules/contracts/index.js').read_text(), 'contract')
            self.assertFalse(any(p.is_symlink() for p in moved.rglob('*')))
            self.assertEqual(subprocess.check_output([moved/'node/bin/npm','test']).decode(), 'package-relative-ok:test')

    def test_esm_workspace_symlinks_materialize_as_relocatable_shims_without_duplicating_node_modules(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            source, out = root/'prepared', root/'packaged'
            for name in [
                'packages/contracts/dist',
                'packages/contracts/node_modules/zod',
                'services/project/dist',
                'services/project/node_modules/@scan-to-make',
                'services/companion/dist',
                'services/companion/node_modules/@scan-to-make',
            ]:
                (source/name).mkdir(parents=True, exist_ok=True)
            (source/'packages/contracts/package.json').write_text(
                '{"name":"@scan-to-make/contracts","type":"module","exports":{".":{"import":"./dist/index.js"}}}\n'
            )
            (source/'packages/contracts/dist/index.js').write_text('export const TOKEN = { id: "contracts-singleton" };\n')
            (source/'packages/contracts/node_modules/zod/big.bin').write_bytes(b'z' * 65536)
            (source/'services/project/package.json').write_text(
                '{"name":"@scan-to-make/project","type":"module","exports":{".":{"import":"./dist/index.js"}},"dependencies":{"@scan-to-make/contracts":"file:../../packages/contracts"}}\n'
            )
            (source/'services/project/dist/index.js').write_text(
                'import { TOKEN } from "@scan-to-make/contracts"; export const PROJECT_TOKEN = TOKEN;\n'
            )
            (source/'services/project/node_modules/@scan-to-make/contracts').symlink_to('../../../../packages/contracts')
            (source/'services/companion/package.json').write_text(
                '{"name":"@scan-to-make/companion","type":"module","dependencies":{"@scan-to-make/contracts":"file:../../packages/contracts","@scan-to-make/project":"file:../project"}}\n'
            )
            (source/'services/companion/node_modules/@scan-to-make/contracts').symlink_to('../../../../packages/contracts')
            (source/'services/companion/node_modules/@scan-to-make/project').symlink_to('../../../project')

            module.materialize(source, out)
            moved = root/'relocated'
            out.rename(moved)

            self.assertFalse(any(p.is_symlink() for p in moved.rglob('*')))
            # Heavy node_modules inside packages/contracts must exist ONLY ONCE, never inside shims.
            zod_copies = list(moved.rglob('big.bin'))
            self.assertEqual(len(zod_copies), 1, zod_copies)
            # Nested file: dependency shim still exists for check-bundled-runtime.mjs.
            self.assertTrue((moved/'services/companion/node_modules/@scan-to-make/project/node_modules/@scan-to-make/contracts/package.json').is_file())
            # Node imports resolve cleanly after relocation and share one canonical module instance.
            check = (
                f"import {{ TOKEN }} from {str(moved/'services/companion/node_modules/@scan-to-make/contracts/dist/index.js')!r};"
                f"import {{ PROJECT_TOKEN }} from {str(moved/'services/companion/node_modules/@scan-to-make/project/dist/index.js')!r};"
                "if (TOKEN !== PROJECT_TOKEN || TOKEN.id !== 'contracts-singleton') process.exit(1);"
                "console.log('ok');"
            )
            self.assertEqual(subprocess.check_output(['node', '--input-type=module', '-e', check]).decode().strip(), 'ok')

    def test_escaping_link_and_directory_cycle_are_refused(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary);source=root/'source';source.mkdir()
            (source/'escape').symlink_to('/etc/passwd')
            with self.assertRaisesRegex(ValueError, 'escapes'):module.materialize(source,root/'out')
            (source/'escape').unlink();(source/'cycle').symlink_to(source)
            with self.assertRaisesRegex(ValueError, 'cycle'):module.materialize(source,root/'out2')

if __name__ == '__main__':unittest.main()
