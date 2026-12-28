#!/usr/bin/env python3
"""Fail builds when shipped packages or payloads grow past their size limits."""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import os
from pathlib import Path
import sys


@dataclass(frozen=True)
class SizeLimit:
    max_bytes: int
    max_files: int | None = None
    note: str = ''


# Limits reflect the bundled/optimised payloads (perf/ship-optimised-payload and #945) with
# headroom for normal feature growth, while catching accidental unbundled trees, Intel slices,
# duplicate runtimes, or unused media returning.
LIMITS: dict[str, SizeLimit] = {
    'companion-source': SizeLimit(
        max_bytes=5_000_000,
        max_files=700,
        note='slimmed companion workspace tree (~3.0 MB, 438 files baseline)',
    ),
    'companion-bundle': SizeLimit(
        max_bytes=4_000_000,
        max_files=150,
        note='services/companion/dist/bundle (~2.6 MB, 88 files baseline)',
    ),
    'linux-frontend': SizeLimit(
        max_bytes=2_500_000,
        max_files=50,
        note='apps/linux/dist Vite bundle (~1.2 MB, 7 files baseline)',
    ),
    'mac-payload': SizeLimit(
        max_bytes=300_000_000,
        max_files=5_000,
        note='apps/mac/Payload (~253 MB, 4,009 files baseline)',
    ),
    'mac-zip': SizeLimit(
        max_bytes=105_000_000,
        note='Counterpart-<build>.zip release archive (~85.3 MB baseline)',
    ),
    'linux-payload': SizeLimit(
        max_bytes=475_000_000,
        note='Linux host Payload without optional reconstruction (~414 MB baseline)',
    ),
    'linux-deb': SizeLimit(
        max_bytes=140_000_000,
        note='Linux .deb without optional reconstruction (131.8 MB in 2.0 beta 10)',
    ),
    'linux-appimage': SizeLimit(
        max_bytes=215_000_000,
        note='Linux .AppImage without optional reconstruction (202.5 MB in 2.0 beta 10)',
    ),
    'ios-app': SizeLimit(
        max_bytes=24_000_000,
        note='iPhone/iPad ScanToMake.app (~16.9 MB after #945 removes 12.9 MB tutorial videos)',
    ),
    'ios-app-unstripped': SizeLimit(
        max_bytes=62_000_000,
        note='the same app from a plain Release build, which keeps its symbols (~50.6 MB after #945)',
    ),
    'android-apk': SizeLimit(
        max_bytes=7_000_000,
        note='Android release APK (~4.3 MB baseline)',
    ),
}


def format_mb(num_bytes: int) -> str:
    return f'{num_bytes / 1_000_000:.2f} MB'


def measure_path(target: Path) -> tuple[int, int, list[tuple[int, str]]]:
    """Return (total_bytes, file_count, top_10_largest) without following symlinks."""
    if not target.exists():
        raise FileNotFoundError(f'Package target does not exist: {target}')
    if target.is_file():
        size = target.stat().st_size
        return size, 1, [(size, target.name)]

    total_bytes = 0
    file_count = 0
    largest: list[tuple[int, str]] = []
    seen_inodes: set[tuple[int, int]] = set()

    for root, _dirs, filenames in os.walk(target, followlinks=False):
        root_path = Path(root)
        for name in filenames:
            entry = root_path / name
            if entry.is_symlink():
                continue
            try:
                st = entry.lstat()
            except FileNotFoundError:
                continue
            file_count += 1
            if st.st_nlink > 1:
                inode = (st.st_dev, st.st_ino)
                if inode in seen_inodes:
                    continue
                seen_inodes.add(inode)
            total_bytes += st.st_size
            rel = entry.relative_to(target).as_posix()
            if len(largest) < 10:
                largest.append((st.st_size, rel))
                largest.sort(reverse=True)
            elif st.st_size > largest[-1][0]:
                largest[-1] = (st.st_size, rel)
                largest.sort(reverse=True)

    return total_bytes, file_count, largest


def check_target(
    name: str,
    target: Path,
    *,
    limits: dict[str, SizeLimit] = LIMITS,
) -> tuple[int, int]:
    if name not in limits:
        known = ', '.join(sorted(limits))
        raise ValueError(f'Unknown size-limit target {name!r}; expected one of: {known}')
    limit = limits[name]
    total_bytes, file_count, largest = measure_path(target)
    violations: list[str] = []
    if total_bytes > limit.max_bytes:
        violations.append(
            f'size {format_mb(total_bytes)} ({total_bytes} B) exceeds limit '
            f'{format_mb(limit.max_bytes)} ({limit.max_bytes} B)'
        )
    if limit.max_files is not None and file_count > limit.max_files:
        violations.append(f'file count {file_count} exceeds limit {limit.max_files}')
    if violations:
        details = '\n'.join(f'  {format_mb(size):>10}  {rel}' for size, rel in largest)
        raise ValueError(
            f'{name} size limit failed for {target}: {"; ".join(violations)}\n'
            f'Largest files:\n{details}'
        )
    return total_bytes, file_count


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('target', choices=sorted(LIMITS), help='Named package/payload budget')
    parser.add_argument('path', type=Path, help='Built file or directory to measure')
    args = parser.parse_args(argv)
    try:
        total_bytes, file_count = check_target(args.target, args.path)
    except (FileNotFoundError, ValueError) as error:
        print(f'REFUSED: {error}', file=sys.stderr)
        return 1
    limit = LIMITS[args.target]
    files_part = (
        f', {file_count} / {limit.max_files} files'
        if limit.max_files is not None
        else f', {file_count} file{"s" if file_count != 1 else ""}'
    )
    print(
        f'Size limit ok ({args.target}): {format_mb(total_bytes)} / '
        f'{format_mb(limit.max_bytes)}{files_part}'
    )
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
