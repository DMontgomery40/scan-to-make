#!/usr/bin/env python3
"""Instruction files stay small, undated and said once. Run by branch_check.py --merge; exit 1 blocks the merge."""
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
QUOTE = re.compile(r'\bDavid\b[^.\n]{0,40}(?:20\d\d|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d)')
MODEL = re.compile(r'\b(?:claude-\w+|opus|sonnet|haiku|fable|gemini|gpt-?\d[\w.]*|muse|grok)\b(?!\.md)', re.I)


def check(ref, cwd=None):
    text = {}
    for path in CAPS:
        done = subprocess.run(['git', 'show', f'{ref}:{path}'], capture_output=True, cwd=cwd)
        if done.returncode == 0:
            text[path] = done.stdout.decode()
    bad, labels = [], {}
    for path, body in text.items():
        size = len(body.encode())
        if size > CAPS[path]:
            bad.append(f'{path}: {size} bytes, cap {CAPS[path]}')
        for n, line in enumerate(body.splitlines(), 1):
            if path in UNDATED and QUOTE.search(line):
                bad.append(f'{path}:{n}: dated David quote; state the fact or put context in an issue')
            if path in UNDATED and MODEL.search(line):
                bad.append(f'{path}:{n}: names a model ({MODEL.search(line).group(0)}); these expire')
            label = re.match(r'\s*- \*\*(.+?):?\*\*', line)
            if label and path in UNDATED:
                labels.setdefault(label.group(1).lower(), set()).add(path)
    bad += [f'"{label}" is stated in {" and ".join(sorted(paths))}; keep one'
            for label, paths in labels.items() if len(paths) > 1]
    return bad


if __name__ == '__main__':
    problems = check(sys.argv[1] if len(sys.argv) > 1 else 'HEAD')
    print('\n'.join(problems) or 'doc budget: ok')
    sys.exit(bool(problems))
