"""Verify doc_budget catches size bloat, retired PRDs, dated quotes, expiring model names, duplicate labels, and added dated rule comments."""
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
    commit_files(root, files, 'init')
    return root


def commit_files(root, files, message):
    for rel, content in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content)
    subprocess.run(['git', 'add', '.'], cwd=root, check=True)
    subprocess.run(['git', 'commit', '-q', '-m', message], cwd=root, check=True)


class DocBudgetTests(unittest.TestCase):
    def test_clean_repo_passes(self):
        repo = make_repo(self, {'AGENTS.md': '# Repo\n\n- **Safety:** keep it safe.\n'})
        self.assertEqual(doc_budget.check('HEAD', cwd=repo), [])

    def test_over_budget_fails(self):
        repo = make_repo(self, {'AGENTS.md': 'x' * (doc_budget.CAPS['AGENTS.md'] + 10)})
        bad = doc_budget.check('HEAD', cwd=repo)
        self.assertTrue(any('cap 4000' in b for b in bad), bad)

    def test_retired_prd_and_superpowers_files_fail(self):
        repo = make_repo(self, {
            'docs/design/overhaul/PRD.md': '# Old PRD\n',
            'docs/superpowers/plans/old.md': '# Old plan\n',
        })
        bad = doc_budget.check('HEAD', cwd=repo)
        self.assertTrue(any('retired PRD file' in b for b in bad), bad)
        self.assertTrue(any('retired sprint-plan archive' in b for b in bad), bad)

    def test_dated_quote_model_name_and_prd_ref_in_docs_fail(self):
        repo = make_repo(self, {
            'docs/operations.md': 'David, Nov 11: always use opus or claude-fable-5-2 per PRD §8.0.\n',
        })
        bad = doc_budget.check('HEAD', cwd=repo)
        self.assertTrue(any('dated David quote' in b for b in bad), bad)
        self.assertTrue(any('names a model' in b for b in bad), bad)
        self.assertTrue(any('retired PRD' in b for b in bad), bad)

    def test_duplicate_bold_label_across_files_fails(self):
        repo = make_repo(self, {
            'AGENTS.md': '- **No AI attribution:** none.\n',
            'docs/operations.md': '- **No AI attribution:** none.\n',
        })
        bad = doc_budget.check('HEAD', cwd=repo)
        self.assertTrue(any('no ai attribution' in b for b in bad), bad)

    def test_diff_blocks_newly_added_dated_rule_and_prd_comments_in_code(self):
        repo = make_repo(self, {
            'AGENTS.md': '# Repo\n',
            'apps/mobile/ios/PrintSheet.swift': '// Existing legacy comment (Nov 5): old\nstruct PrintSheet {}\n',
        })
        base = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=repo, text=True).strip()
        commit_files(repo, {
            'apps/mobile/ios/PrintSheet.swift': (
                '// Existing legacy comment (Nov 5): old\n'
                '// What will print (Nov 5): never show a design render\n'
                '// Matches PRD §5.4 and David, Nov 9 guidance\n'
                'struct PrintSheet {}\n'
            ),
        }, 'add rule comments')
        bad = doc_budget.check('HEAD', base=base, cwd=repo)
        self.assertTrue(any('dated rule comment' in b and 'PrintSheet.swift:2' in b for b in bad), bad)
        self.assertTrue(any('retired PRD' in b and 'PrintSheet.swift:3' in b for b in bad), bad)
        self.assertTrue(any('dated David quote' in b and 'PrintSheet.swift:3' in b for b in bad), bad)
        # Untouched legacy line 1 is not blamed on unrelated PRs
        self.assertFalse(any('PrintSheet.swift:1' in b for b in bad), bad)

    def test_diff_allows_normal_code_comments_and_dates_in_strings(self):
        repo = make_repo(self, {'AGENTS.md': '# Repo\n', 'apps/mac/View.swift': 'let x = 1\n'})
        base = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=repo, text=True).strip()
        commit_files(repo, {
            'apps/mac/View.swift': (
                '// Render the preview with the selected spool tint.\n'
                'let sampleLabel = "Printed (Nov 5)"\n'
            ),
        }, 'normal comment and string')
        self.assertEqual(doc_budget.check('HEAD', base=base, cwd=repo), [])


if __name__ == '__main__':
    unittest.main()
