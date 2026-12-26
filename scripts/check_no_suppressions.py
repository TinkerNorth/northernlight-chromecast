#!/usr/bin/env python3
"""Enforce zero lint and type suppressions across source, test, script, workflow, and config files.

Usage:
    python3 scripts/check_no_suppressions.py [path ...]
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

DEFAULT_TARGETS = (
    Path("src"),
    Path("e2e"),
    Path("tools"),
    Path("scripts"),
    Path(".github/workflows"),
    Path(".githooks/pre-commit"),
    Path("vite.config.ts"),
    Path("vitest.config.ts"),
    Path("vitest.tools.config.ts"),
    Path("playwright.config.ts"),
    Path("eslint.config.mjs"),
)

SCAN_EXTENSIONS = frozenset(
    {
        ".ts",
        ".tsx",
        ".mts",
        ".cts",
        ".js",
        ".jsx",
        ".mjs",
        ".cjs",
        ".css",
        ".html",
        ".py",
        ".sh",
        ".yml",
        ".yaml",
    }
)

TS_ONLY_EXTENSIONS = frozenset({".ts", ".mts", ".cts"})

SELF_PATHS = frozenset(
    {
        Path(__file__).resolve(),
        Path(__file__).resolve().with_name("check_no_suppressions_test.py"),
    }
)

FORBIDDEN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("eslint-disable", re.compile(r"eslint-disable")),
    (
        "eslint inline off",
        re.compile(r"/\*\s*eslint\s[^*]*:\s*(?:\[\s*)?(?:0\b|[\"']off[\"'])"),
    ),
    ("stylelint-disable", re.compile(r"stylelint-disable")),
    ("prettier-ignore", re.compile(r"prettier-ignore")),
    ("shellcheck disable", re.compile(r"shellcheck\s+disable")),
    ("gitleaks:allow", re.compile(r"gitleaks:allow")),
    ("v8 ignore", re.compile(r"\bv8\s+ignore\b")),
    ("c8 ignore", re.compile(r"\bc8\s+ignore\b")),
    ("istanbul ignore", re.compile(r"\bistanbul\s+ignore\b")),
    ("@ts-expect-error", re.compile(r"@ts-expect-error")),
    ("@ts-ignore", re.compile(r"@ts-ignore")),
    ("@ts-nocheck", re.compile(r"@ts-nocheck")),
    ("as any", re.compile(r"\bas\s+any\b")),
    ("as unknown as", re.compile(r"\bas\s+unknown\s+as\b")),
    ("noqa", re.compile(r"\bnoqa\b", re.IGNORECASE)),
    ("type: ignore", re.compile(r"type:\s*ignore")),
    ("pyright: ignore", re.compile(r"pyright:\s*ignore")),
    ("mypy: ignore-errors", re.compile(r"mypy:\s*ignore-errors")),
    ("mypy: disable-error-code", re.compile(r"mypy:\s*disable-error-code")),
)

TS_ONLY_FORBIDDEN_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("<any>", re.compile(r"<\s*any\s*>")),
)


def is_skipped_self_file(path: Path) -> bool:
    """Return True when path points to this checker or its unit test module."""
    return path.resolve() in SELF_PATHS


def iter_files(targets: tuple[Path, ...]) -> list[Path]:
    """Collect sorted files matching SCAN_EXTENSIONS under the given paths."""
    files: list[Path] = []
    for target in targets:
        if target.is_file():
            if not is_skipped_self_file(target):
                files.append(target)
        elif target.is_dir():
            for child in sorted(target.rglob("*")):
                if (
                    child.is_file()
                    and "node_modules" not in child.parts
                    and child.suffix in SCAN_EXTENSIONS
                    and not is_skipped_self_file(child)
                ):
                    files.append(child)
    return sorted(set(files))


def scan_file(path: Path) -> list[str]:
    """Return formatted violation strings for any forbidden suppression in path."""
    text = path.read_text(encoding="utf-8")
    patterns = (
        FORBIDDEN_PATTERNS + TS_ONLY_FORBIDDEN_PATTERNS
        if path.suffix in TS_ONLY_EXTENSIONS
        else FORBIDDEN_PATTERNS
    )
    hits: list[tuple[int, int, str]] = []
    seen: set[tuple[int, str]] = set()
    for label, pattern in patterns:
        for match in pattern.finditer(text):
            line_no = text.count("\n", 0, match.start()) + 1
            key = (line_no, label)
            if key not in seen:
                seen.add(key)
                hits.append((line_no, match.start(), label))
    hits.sort()
    return [
        f"{path}:{line_no}: forbidden suppression '{label}'"
        for line_no, _, label in hits
    ]


def scan_files(targets: tuple[Path, ...]) -> list[str]:
    """Return formatted violation strings for any forbidden suppression found."""
    violations: list[str] = []
    for path in iter_files(targets):
        violations.extend(scan_file(path))
    return violations


def main(argv: list[str] | None = None) -> int:
    args = argv if argv is not None else sys.argv[1:]
    if args:
        targets = tuple(Path(a) for a in args)
        missing = [target for target in targets if not target.exists()]
        if missing:
            for target in missing:
                print(
                    f"check_no_suppressions: target path does not exist: {target}",
                    file=sys.stderr,
                )
            return 2
    else:
        targets = DEFAULT_TARGETS

    violations = scan_files(targets)
    if violations:
        for violation in violations:
            print(violation, file=sys.stderr)
        print(
            f"check_no_suppressions: found {len(violations)} forbidden suppression(s).",
            file=sys.stderr,
        )
        return 1

    print("check_no_suppressions: zero lint or type suppressions found.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
