#!/usr/bin/env python3
"""Instruction files stay small, undated, and free of retired PRD/dated-rule folklore.

Run by branch_check.py --merge; exit 1 blocks the merge.
  python3 scripts/doc_budget.py [ref] [--base origin/main]
  python3 scripts/doc_budget.py --audit-comments [ref]
"""
import argparse
import os
import re
import subprocess
import sys

CAPS = {
    'AGENTS.md': 4000,
    'android/AGENTS.md': 2000,
    'docs/operations.md': 7000,
    'docs/infrastructure.md': 7000,
    'docs/status/handoff.md': 4000,
    'docs/status/board.md': 1500,
}
UNDATED = ('AGENTS.md', 'android/AGENTS.md', 'docs/operations.md', 'docs/infrastructure.md')
NO_PRD_DOCS = ('AGENTS.md', 'android/AGENTS.md', 'docs/operations.md', 'docs/infrastructure.md', 'README.md', 'scripts/README.md')
CODE_SUFFIXES = {'.swift', '.ts', '.tsx', '.mjs', '.js', '.kt', '.rs', '.py', '.sh', '.css', '.yml', '.yaml', '.jsonc'}
CODE_ROOTS = ('apps/', 'services/', 'packages/', 'android/', 'tools/', 'scripts/')
SELF_EXCLUDE = {'scripts/doc_budget.py', 'scripts/tests/test_doc_budget.py'}

QUOTE = re.compile(r'\bDavid\b[^.\n]{0,40}(?:20\d\d|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d)')
DATED_RULE = re.compile(r'\((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}\b')
PRD_REF = re.compile(r'\bPRD(?:\.md|\s*§\s*\d)')
MODEL = re.compile(r'\b(?:claude-\w+|opus|sonnet|haiku|fable|gemini|gpt-?\d[\w.]*|muse|grok)\b(?!\.md)', re.I)
COMMENT_PREFIX = re.compile(r'^\s*(?://|/\*|\*|#|"""|\'\'\'|\{/\*|<!--)')
INLINE_COMMENT = re.compile(r'(?:\s//\s|\s#\s|/\*|\{/\*)')
HUNK_HDR = re.compile(r'^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@')


def _git(args, cwd=None):
    return subprocess.run(['git', *args], capture_output=True, text=True, cwd=cwd)


def _comment_fragment(line):
    if COMMENT_PREFIX.match(line) or '"""' in line or "'''" in line:
        return line
    m = INLINE_COMMENT.search(line)
    return line[m.start():] if m else ''


def _check_code_line(path, lineno, line):
    problems = []
    if PRD_REF.search(line):
        problems.append(f'{path}:{lineno}: references retired PRD ({PRD_REF.search(line).group(0)})')
    if QUOTE.search(line):
        problems.append(f'{path}:{lineno}: dated David quote in code; state the behavior directly')
    comment = _comment_fragment(line)
    if comment and DATED_RULE.search(comment):
        problems.append(f'{path}:{lineno}: dated rule comment ({DATED_RULE.search(comment).group(0)}); state the behavior without a date')
    return problems


def check_diff(base, ref, cwd=None):
    done = _git(['diff', '--no-color', '-U0', f'{base}...{ref}'], cwd=cwd)
    if done.returncode != 0:
        done = _git(['diff', '--no-color', '-U0', base, ref], cwd=cwd)
    if done.returncode != 0:
        return []
    bad, path, lineno = [], '', 0
    for raw in done.stdout.splitlines():
        if raw.startswith('+++ '):
            path = raw[6:] if raw.startswith('+++ b/') else ''
            lineno = 0
            continue
        if raw.startswith('@@ '):
            m = HUNK_HDR.match(raw)
            lineno = int(m.group(1)) if m else 0
            continue
        if not raw.startswith('+') or raw.startswith('+++ '):
            continue
        added = raw[1:]
        cur = lineno
        lineno += 1
        if not path or path in SELF_EXCLUDE:
            continue
        if path.endswith('.md'):
            if PRD_REF.search(added):
                bad.append(f'{path}:{cur}: references retired PRD ({PRD_REF.search(added).group(0)})')
        elif os.path.splitext(path)[1] in CODE_SUFFIXES:
            bad.extend(_check_code_line(path, cur, added))
    return bad


def check(ref, base=None, cwd=None):
    bad, labels, text = [], {}, {}
    tree = _git(['ls-tree', '-r', '--name-only', ref], cwd=cwd)
    if tree.returncode == 0:
        for rel in tree.stdout.splitlines():
            if os.path.basename(rel) == 'PRD.md':
                bad.append(f'{rel}: retired PRD file; do not add or restore PRDs')
            elif rel.startswith('docs/superpowers/'):
                bad.append(f'{rel}: retired sprint-plan archive; keep plans out of tracked docs')
    for path in set(CAPS) | set(NO_PRD_DOCS):
        done = _git(['show', f'{ref}:{path}'], cwd=cwd)
        if done.returncode == 0:
            text[path] = done.stdout
    for path, body in sorted(text.items()):
        if path in CAPS:
            size = len(body.encode())
            if size > CAPS[path]:
                bad.append(f'{path}: {size} bytes, cap {CAPS[path]}')
        for n, line in enumerate(body.splitlines(), 1):
            if path in NO_PRD_DOCS and PRD_REF.search(line):
                bad.append(f'{path}:{n}: references retired PRD ({PRD_REF.search(line).group(0)})')
            if path in UNDATED and QUOTE.search(line):
                bad.append(f'{path}:{n}: dated David quote; state the fact or put context in an issue')
            if path in UNDATED and MODEL.search(line):
                bad.append(f'{path}:{n}: names a model ({MODEL.search(line).group(0)}); these expire')
            label = re.match(r'\s*- \*\*(.+?):?\*\*', line)
            if label and path in UNDATED:
                labels.setdefault(label.group(1).lower(), set()).add(path)
    bad += [f'"{label}" is stated in {" and ".join(sorted(paths))}; keep one'
            for label, paths in labels.items() if len(paths) > 1]
    if base:
        bad += check_diff(base, ref, cwd=cwd)
    return bad


def audit_comments(ref='HEAD', cwd=None):
    tree = _git(['ls-tree', '-r', '--name-only', ref], cwd=cwd)
    if tree.returncode != 0:
        return {}
    found = {}
    for rel in tree.stdout.splitlines():
        if rel in SELF_EXCLUDE or not rel.startswith(CODE_ROOTS):
            continue
        if os.path.splitext(rel)[1] not in CODE_SUFFIXES:
            continue
        done = _git(['show', f'{ref}:{rel}'], cwd=cwd)
        if done.returncode != 0:
            continue
        hits = []
        for n, line in enumerate(done.stdout.splitlines(), 1):
            probs = _check_code_line(rel, n, line)
            if probs:
                hits.append((n, line.strip()[:140]))
        if hits:
            found[rel] = hits
    return found


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('ref', nargs='?', default='HEAD')
    ap.add_argument('--base', help='base ref to inspect added diff lines for dated rule comments or PRD references')
    ap.add_argument('--audit-comments', action='store_true', help='list existing dated-rule or PRD comments across tracked code')
    a = ap.parse_args()
    if a.audit_comments:
        found = audit_comments(a.ref)
        total = sum(len(v) for v in found.values())
        print(f'{len(found)} files, {total} lines with dated-rule or PRD comments')
        for rel, hits in sorted(found.items()):
            print(f'  {rel} ({len(hits)})')
        return 0
    problems = check(a.ref, base=a.base)
    print('\n'.join(problems) or 'doc budget: ok')
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
