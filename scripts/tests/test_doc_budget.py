"""Verify doc_budget catches size bloat, dated quotes, expiring model names, and duplicate rule labels."""
import lane_isolation  # noqa: F401
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import doc_budget  # noqa: E402


def make_repo(test, files):
    root = pathlib.Path(tempfile.mkdtemp(prefix='doc-budget-test-'))
    test.addCleanup(shutil.rmtree, root, ignore_errors=True)
    subprocess.run(['git', 'init', '-q'], cwd=root, check=True)
    subprocess.run(['git', 'config', 'user.email', 'test@example.com'], cwd=root, check=True)
    subprocess.run(['git', 'config', 'user.name', 'Test'], cwd=root, check=True)
    for rel, content in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content)
    subprocess.run(['git', 'add', '.'], cwd=root, check=True)
    subprocess.run(['git', 'commit', '-q', '-m', 'init'], cwd=root, check=True)
    return root


class DocBudgetTests(unittest.TestCase):
    def test_clean_repo_passes(self):
        repo = make_repo(self, {'AGENTS.md': '# Repo\n\n- **Safety:** keep it safe.\n'})
        self.assertEqual(doc_budget.check('HEAD', cwd=repo), [])

    def test_over_budget_fails(self):
        repo = make_repo(self, {'AGENTS.md': 'x' * (doc_budget.CAPS['AGENTS.md'] + 10)})
        bad = doc_budget.check('HEAD', cwd=repo)
        self.assertTrue(any('cap 4000' in b for b in bad), bad)

    def test_dated_quote_and_model_name_fail(self):
        repo = make_repo(self, {
            'docs/operations.md': 'David, Nov 11: always use opus or claude-fable-5-2 here.\n',
        })
        bad = doc_budget.check('HEAD', cwd=repo)
        self.assertTrue(any('dated David quote' in b for b in bad), bad)
        self.assertTrue(any('names a model' in b for b in bad), bad)

    def test_duplicate_bold_label_across_files_fails(self):
        repo = make_repo(self, {
            'AGENTS.md': '- **No AI attribution:** none.\n',
            'docs/operations.md': '- **No AI attribution:** none.\n',
        })
        bad = doc_budget.check('HEAD', cwd=repo)
        self.assertTrue(any('no ai attribution' in b for b in bad), bad)


if __name__ == '__main__':
    unittest.main()
