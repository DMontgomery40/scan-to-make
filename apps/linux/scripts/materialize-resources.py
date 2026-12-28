#!/usr/bin/env python3
"""Make a self-contained Tauri resource tree; its bundler omits directory links.

Resolve every internal directory link (including nested npm file dependencies).
Internal ESM workspace package links inside node_modules become lightweight,
relocatable ESM re-export shims pointing at the single canonical package in the
resource tree instead of recursively duplicating each package and its node_modules.
Executable file links become relocatable launchers to their original package path:
copying npm-cli.js to bin/npm breaks its relative require('../lib/cli.js').
No links may escape the prepared, app-owned resource tree.
"""
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import sys

_DEFAULT_EXPORT_RE = re.compile(r'(?m)^\s*export\s+(?:default\b|\{[^}]*\bas\s+default\b)')


def _esm_export_entries(resolved: Path) -> tuple[dict, list[str]] | None:
    """Return (manifest, relative .js entry paths) if `resolved` is a pure ESM package safe to shim."""
    pkg_json = resolved / 'package.json'
    if not pkg_json.is_file() or pkg_json.is_symlink():
        return None
    try:
        manifest = json.loads(pkg_json.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    if not isinstance(manifest, dict) or manifest.get('type') != 'module':
        return None
    if manifest.get('bin') or manifest.get('main'):
        return None
    exports = manifest.get('exports')
    if not isinstance(exports, dict) or not exports:
        return None
    entries: list[str] = []
    seen: set[str] = set()
    for key, value in exports.items():
        if not isinstance(key, str) or '*' in key:
            return None
        if isinstance(value, str):
            target = value
        elif isinstance(value, dict):
            if any(k not in {'import', 'default', 'types'} for k in value):
                return None
            target = value.get('import') or value.get('default')
        else:
            return None
        if not isinstance(target, str) or '*' in target or not target.endswith('.js'):
            return None
        try:
            real_target = (resolved / target).resolve(strict=True)
        except OSError:
            return None
        if not real_target.is_file() or not real_target.is_relative_to(resolved):
            return None
        if target not in seen:
            seen.add(target)
            entries.append(target)
    return (manifest, entries) if entries else None


def materialize(source: Path, destination: Path):
    source = source.resolve(strict=True)
    destination = destination.absolute()
    if destination.exists() and any(destination.iterdir()):
        raise ValueError('Output must be absent or empty')
    if destination == source or source in destination.parents:
        raise ValueError('Output must be outside the source tree')
    links = []

    def try_esm_shim(path: Path, resolved: Path, out: Path, ancestors: frozenset[Path]) -> bool:
        if 'node_modules' not in path.relative_to(source).parts:
            return False
        info = _esm_export_entries(resolved)
        if info is None:
            return False
        manifest, entries = info
        links.append(str(path.relative_to(source)))
        out.mkdir(parents=True, exist_ok=True)
        shutil.copy2(resolved / 'package.json', out / 'package.json')
        for entry in entries:
            real_target = (resolved / entry).resolve(strict=True)
            if not real_target.is_relative_to(source):
                raise ValueError(f'Resource link escapes payload: {path.relative_to(source)}')
            shim_path = out / entry
            shim_path.parent.mkdir(parents=True, exist_ok=True)
            dest_target = destination / real_target.relative_to(source)
            rel = Path(os.path.relpath(dest_target, shim_path.parent)).as_posix()
            if not rel.startswith('.'):
                rel = './' + rel
            lines = [f'export * from {json.dumps(rel)};']
            if _DEFAULT_EXPORT_RE.search(real_target.read_text(encoding='utf-8', errors='replace')):
                lines.append(f'export {{ default }} from {json.dumps(rel)};')
            shim_path.write_text('\n'.join(lines) + '\n', encoding='utf-8')
        # Preserve nested `file:` workspace dependencies as shims so check-bundled-runtime.mjs
        # and nested Node lookups resolve through the same canonical targets without duplicating files.
        deps = manifest.get('dependencies')
        if isinstance(deps, dict):
            for dep_name, dep_spec in sorted(deps.items()):
                if not isinstance(dep_spec, str) or not dep_spec.startswith('file:'):
                    continue
                dep_src = resolved / 'node_modules' / dep_name
                if dep_src.exists() or dep_src.is_symlink():
                    copy(dep_src, out / 'node_modules' / dep_name, ancestors | {resolved})
        shutil.copystat(resolved, out)
        return True

    def copy(path: Path, out: Path, ancestors: frozenset[Path]):
        resolved = path.resolve(strict=True)
        if not resolved.is_relative_to(source):
            raise ValueError(f'Resource link escapes payload: {path.relative_to(source)}')
        if resolved.is_dir():
            if resolved in ancestors:
                raise ValueError(f'Resource directory link cycle: {path.relative_to(source)}')
            if path.is_symlink() and try_esm_shim(path, resolved, out, ancestors):
                return
            if path.is_symlink():
                links.append(str(path.relative_to(source)))
            out.mkdir(parents=True, exist_ok=True)
            for child in sorted(resolved.iterdir()):
                copy(child, out / child.name, ancestors | {resolved})
            shutil.copystat(resolved, out)
        elif resolved.is_file():
            out.parent.mkdir(parents=True, exist_ok=True)
            if path.is_symlink() and os.access(resolved, os.X_OK):
                target = destination / resolved.relative_to(source)
                relative = os.path.relpath(target, out.parent)
                out.write_text('#!/bin/sh\nexec "$(dirname -- "$0")"/' + shlex.quote(relative) + ' "$@"\n')
                out.chmod(resolved.stat().st_mode & 0o777)
                links.append(str(path.relative_to(source)))
            else:
                shutil.copy2(resolved, out)
        else:
            raise ValueError(f'Resource is not a regular file: {path.relative_to(source)}')

    copy(source, destination, frozenset())
    if any(path.is_symlink() for path in destination.rglob('*')):
        raise ValueError('Materialized resources still contain symbolic links')
    return links


if __name__ == '__main__':
    if len(sys.argv) != 3:
        raise SystemExit('Usage: materialize-resources.py PREPARED_RESOURCES BUNDLE_RESOURCES')
    for entry in materialize(Path(sys.argv[1]), Path(sys.argv[2])):
        print('Materialized ' + entry)
