#!/usr/bin/env python3
"""Instruction files stay small, undated, and free of retired PRD/dated-rule folklore across the whole tree.

Run by branch_check.py --merge; exit 1 blocks the merge.
  python3 scripts/doc_budget.py [ref]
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
STATUS_DOCS = {'docs/status/handoff.md', 'docs/status/board.md'}
CODE_SUFFIXES = {'.swift', '.ts', '.tsx', '.mjs', '.js', '.kt', '.rs', '.py', '.sh', '.css', '.yml', '.yaml', '.jsonc', '.plist'}
CODE_ROOTS = ('apps/', 'services/', 'packages/', 'android/', 'tools/', 'scripts/', 'tests/')
FIXTURE_ROOT = 'packages/contracts/fixtures/'
SELF_EXCLUDE = {'scripts/doc_budget.py', 'scripts/tests/test_doc_budget.py'}

MONTH_DAY = r'\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}\b'
QUOTE = re.compile(
    rf'(?:\bDavid\b[^.\n]{{0,80}}(?:\b20\d\d\b|{MONTH_DAY})|(?:\b20\d\d-\d\d-\d\d\b|{MONTH_DAY})[^.\n]{{0,80}}\bDavid\b)'
)
QUOTE_MULTILINE = re.compile(
    rf'(?:\bDavid\b[^\n]{{0,40}}\n[^\n]{{0,40}}{MONTH_DAY}|{MONTH_DAY}[^\n]{{0,40}}\n[^\n]{{0,40}}\bDavid\b)'
)
DATED_RULE = re.compile(r'\((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}\b')
PRD_REF = re.compile(r'\bPRD(?:\.md|\s*§\s*\d)')
RETIRED_PATH = re.compile(r'docs/design/overhaul\b')
MODEL = re.compile(r'\b(?:claude-\w+|opus|sonnet|haiku|fable|gemini|gpt-?\d[\w.]*|muse|grok)\b(?!\.md)', re.I)
COMMENT_PREFIX = re.compile(r'^\s*(?://|/\*|\*|#|"""|\'\'\'|\{/\*|<!--)')
INLINE_COMMENT = re.compile(r'(?:\s//\s|\s#\s|/\*|\{/\*|<!--)')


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
    if RETIRED_PATH.search(line):
        problems.append(f'{path}:{lineno}: references removed docs/design/overhaul path')
    comment = _comment_fragment(line)
    if comment and QUOTE.search(comment):
        problems.append(f'{path}:{lineno}: dated David quote in code; state the behavior directly')
    if comment and DATED_RULE.search(comment):
        problems.append(f'{path}:{lineno}: dated rule comment ({DATED_RULE.search(comment).group(0)}); state the behavior without a date')
    return problems


def _check_multiline_quotes(path, body, seen_lines, comments_only=False):
    problems = []
    lines = body.splitlines()
    for m in QUOTE_MULTILINE.finditer(body):
        lineno = body.count('\n', 0, m.start()) + 1
        if lineno in seen_lines:
            continue
        if comments_only:
            l1 = lines[lineno - 1] if lineno - 1 < len(lines) else ''
            l2 = lines[lineno] if lineno < len(lines) else ''
            if not (_comment_fragment(l1) and _comment_fragment(l2)):
                continue
        problems.append(f'{path}:{lineno}: dated David quote across lines; state the behavior directly')
    return problems


def _read_tracked(ref, paths, cwd=None):
    """Read multiple tracked blobs from git ref via a single batch cat-file call."""
    if not paths:
        return {}
    proc = subprocess.run(
        ['git', 'cat-file', '--batch'],
        input=''.join(f'{ref}:{p}\n' for p in paths).encode(),
        capture_output=True,
        cwd=cwd,
    )
    if proc.returncode != 0:
        return {}
    buf = proc.stdout
    out = {}
    pos = 0
    for rel in paths:
        nl = buf.find(b'\n', pos)
        if nl < 0:
            break
        hdr = buf[pos:nl].decode('utf-8', 'replace')
        pos = nl + 1
        if hdr.endswith(' missing'):
            continue
        size = int(hdr.rsplit(' ', 1)[1])
        data = buf[pos:pos + size]
        pos += size + 1  # trailing LF
        try:
            out[rel] = data.decode('utf-8')
        except UnicodeDecodeError:
            pass
    return out


def check(ref, base=None, cwd=None):
    """Full-tree check of instruction doc budgets, retired PRDs, and dated-rule / PRD comments."""
    del base  # full-tree enforcement covers both existing and added lines
    bad, labels = [], {}
    tree = _git(['ls-tree', '-r', '--name-only', ref], cwd=cwd)
    if tree.returncode != 0:
        return [f'doc_budget: could not list tree for {ref}']
    all_files = tree.stdout.splitlines()

    doc_paths, code_paths, fixture_paths = [], [], []
    for rel in all_files:
        if os.path.basename(rel) == 'PRD.md':
            bad.append(f'{rel}: retired PRD file; do not add or restore PRDs')
            continue
        if rel.startswith('docs/superpowers/'):
            bad.append(f'{rel}: retired sprint-plan archive; keep plans out of tracked docs')
            continue
        if rel in SELF_EXCLUDE:
            continue
        if rel in CAPS or rel.endswith('.md'):
            doc_paths.append(rel)
        elif rel.startswith(FIXTURE_ROOT) and rel.endswith('.json'):
            fixture_paths.append(rel)
        elif rel.startswith(CODE_ROOTS) and os.path.splitext(rel)[1] in CODE_SUFFIXES:
            code_paths.append(rel)

    blobs = _read_tracked(ref, doc_paths + code_paths + fixture_paths, cwd=cwd)

    for path in sorted(doc_paths):
        body = blobs.get(path)
        if body is None:
            continue
        if path in CAPS:
            size = len(body.encode())
            if size > CAPS[path]:
                bad.append(f'{path}: {size} bytes, cap {CAPS[path]}')
        seen_quote_lines = set()
        for n, line in enumerate(body.splitlines(), 1):
            if PRD_REF.search(line):
                bad.append(f'{path}:{n}: references retired PRD ({PRD_REF.search(line).group(0)})')
            if RETIRED_PATH.search(line):
                bad.append(f'{path}:{n}: references removed docs/design/overhaul path')
            if path not in STATUS_DOCS and QUOTE.search(line):
                seen_quote_lines.add(n)
                bad.append(f'{path}:{n}: dated David quote; state the fact or put context in an issue')
            if path in UNDATED and MODEL.search(line):
                bad.append(f'{path}:{n}: names a model ({MODEL.search(line).group(0)}); these expire')
            label = re.match(r'\s*- \*\*(.+?):?\*\*', line)
            if label and path in UNDATED:
                labels.setdefault(label.group(1).lower(), set()).add(path)
        if path not in STATUS_DOCS:
            bad.extend(_check_multiline_quotes(path, body, seen_quote_lines))

    bad += [f'"{label}" is stated in {" and ".join(sorted(paths))}; keep one'
            for label, paths in labels.items() if len(paths) > 1]

    for path in sorted(code_paths):
        body = blobs.get(path)
        if body is None:
            continue
        seen_quote_lines = set()
        for n, line in enumerate(body.splitlines(), 1):
            hits = _check_code_line(path, n, line)
            if any('dated David quote' in h for h in hits):
                seen_quote_lines.add(n)
            bad.extend(hits)
        bad.extend(_check_multiline_quotes(path, body, seen_quote_lines, comments_only=True))

    for path in sorted(fixture_paths):
        body = blobs.get(path)
        if body is None:
            continue
        for n, line in enumerate(body.splitlines(), 1):
            if PRD_REF.search(line):
                bad.append(f'{path}:{n}: references retired PRD ({PRD_REF.search(line).group(0)})')
            if RETIRED_PATH.search(line):
                bad.append(f'{path}:{n}: references removed docs/design/overhaul path')
            if QUOTE.search(line):
                bad.append(f'{path}:{n}: dated David quote in fixture; state the behavior directly')

    return bad


def audit_comments(ref='HEAD', cwd=None):
    tree = _git(['ls-tree', '-r', '--name-only', ref], cwd=cwd)
    if tree.returncode != 0:
        return {}
    code_paths = [
        rel for rel in tree.stdout.splitlines()
        if rel not in SELF_EXCLUDE and rel.startswith(CODE_ROOTS) and os.path.splitext(rel)[1] in CODE_SUFFIXES
    ]
    blobs = _read_tracked(ref, code_paths, cwd=cwd)
    found = {}
    for rel in sorted(code_paths):
        body = blobs.get(rel)
        if body is None:
            continue
        hits = []
        seen_quote_lines = set()
        for n, line in enumerate(body.splitlines(), 1):
            line_hits = _check_code_line(rel, n, line)
            if line_hits:
                if any('dated David quote' in h for h in line_hits):
                    seen_quote_lines.add(n)
                hits.append((n, line.strip()[:140]))
        for msg in _check_multiline_quotes(rel, body, seen_quote_lines, comments_only=True):
            lineno = int(msg.split(':', 2)[1])
            hits.append((lineno, msg))
        if hits:
            found[rel] = hits
    return found


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('ref', nargs='?', default='HEAD')
    ap.add_argument('--base', help='accepted for compatibility; check always runs full-tree')
    ap.add_argument('--audit-comments', action='store_true', help='list dated-rule or PRD comments across tracked code')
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
