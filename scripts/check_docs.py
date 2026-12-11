#!/usr/bin/env python3
"""Validate repository Markdown links, anchors, and basic whitespace hygiene."""
from __future__ import annotations

import html
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
FENCE_RE = re.compile(r"(?ms)^\s*(```|~~~)[^\n]*\n.*?^\s*\1\s*$")
LINK_RE = re.compile(r"!?\[[^\]]*\]\((<[^>]+>|[^)]+)\)")
HEADING_RE = re.compile(r"(?m)^#{1,6}\s+(.+?)\s*#*\s*$")
ID_RE = re.compile(r'''\bid\s*=\s*["']([^"']+)["']''', re.IGNORECASE)


def markdown_files() -> list[Path]:
    return sorted(p for p in ROOT.rglob("*.md") if ".git" not in p.parts)


def heading_slug(text: str) -> str:
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"`([^`]*)`", r"\1", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"[*_~]", "", text).lower().strip()
    text = re.sub(r"[^\w\-\s]", "", text, flags=re.UNICODE)
    return re.sub(r"\s+", "-", text)


def anchors_for(path: Path) -> set[str]:
    text = path.read_text(encoding="utf-8")
    anchors = set(ID_RE.findall(text))
    for match in HEADING_RE.finditer(text):
        slug = heading_slug(match.group(1))
        if slug not in anchors:
            anchors.add(slug)
        else:
            suffix = 1
            while f"{slug}-{suffix}" in anchors:
                suffix += 1
            anchors.add(f"{slug}-{suffix}")
    return anchors


def check_file(path: Path, all_files: set[Path]) -> list[str]:
    errors: list[str] = []
    text = path.read_text(encoding="utf-8")
    relative = path.relative_to(ROOT)
    if not text.endswith("\n"):
        errors.append(f"{relative}: missing final newline")
    for number, line in enumerate(text.splitlines(), 1):
        if line.rstrip(" \t") != line:
            errors.append(f"{relative}:{number}: trailing whitespace")

    visible = FENCE_RE.sub("", text)
    for match in LINK_RE.finditer(visible):
        raw = match.group(1).strip()
        if raw.startswith("<") and raw.endswith(">"):
            raw = raw[1:-1]
        # A title may follow the destination, outside angle-bracket notation.
        if not match.group(1).strip().startswith("<"):
            raw = re.split(r'\s+["\']', raw, maxsplit=1)[0]
        raw = html.unescape(raw)
        parts = urlsplit(raw)
        if parts.scheme or parts.netloc:
            continue

        target_text = unquote(parts.path)
        target = (path.parent / target_text).resolve() if target_text else path.resolve()
        if not target.exists():
            line = visible.count("\n", 0, match.start()) + 1
            errors.append(f"{relative}:{line}: broken link target {target_text!r}")
            continue
        if parts.fragment and target.suffix.lower() == ".md":
            if target not in all_files:
                errors.append(f"{relative}: linked Markdown file is outside the repository set")
                continue
            fragment = unquote(parts.fragment)
            if fragment not in anchors_for(target):
                line = visible.count("\n", 0, match.start()) + 1
                errors.append(f"{relative}:{line}: missing anchor #{fragment} in {target.relative_to(ROOT)}")
    return errors


def main() -> int:
    files = markdown_files()
    file_set = {p.resolve() for p in files}
    errors = [error for path in files for error in check_file(path, file_set)]
    if errors:
        print("Markdown documentation checks failed:", file=sys.stderr)
        print("\n".join(f"- {error}" for error in errors), file=sys.stderr)
        return 1
    print(f"Markdown documentation checks passed ({len(files)} files).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
