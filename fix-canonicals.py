#!/usr/bin/env python3
"""
fix-canonicals.py

Scans every .html file in the current folder and makes sure each one has a
correct, self-referencing canonical tag (https://nathanielfranklin.com/<file>.html),
with index.html special-cased to the bare domain root.

Usage — run from your site root (the folder with index.html, stays.html, etc.):

    python3 fix-canonicals.py            # dry run — shows what WOULD change
    python3 fix-canonicals.py --apply    # actually writes the changes

Always run the dry run first and read the output before using --apply.
"""

import re
import sys
from pathlib import Path

BASE_URL = "https://nathanielfranklin.com"
SITE_DIR = Path(".")

CANONICAL_RE = re.compile(
    r'<link\s+rel=["\']canonical["\']\s+href=["\'][^"\']*["\']\s*/?>',
    re.IGNORECASE,
)
TITLE_RE = re.compile(r"</title\s*>", re.IGNORECASE)


def canonical_url_for(filename: str) -> str:
    if filename == "index.html":
        return f"{BASE_URL}/"
    return f"{BASE_URL}/{filename}"


def process_file(path: Path, apply: bool):
    text = path.read_text(encoding="utf-8")
    correct_url = canonical_url_for(path.name)
    correct_tag = f'<link rel="canonical" href="{correct_url}" />'

    match = CANONICAL_RE.search(text)

    if match:
        if correct_url in match.group(0):
            print(f"  OK    {path.name} — already correct")
            return
        new_text = CANONICAL_RE.sub(correct_tag, text, count=1)
        action = "FIX"
    else:
        title_match = TITLE_RE.search(text)
        if not title_match:
            print(f"  SKIP  {path.name} — no <title> tag found, couldn't place canonical")
            return
        insert_at = title_match.end()
        new_text = text[:insert_at] + "\n  " + correct_tag + text[insert_at:]
        action = "ADD"

    print(f"  {action}   {path.name} -> {correct_url}")

    if apply:
        path.write_text(new_text, encoding="utf-8")


def main():
    apply = "--apply" in sys.argv
    html_files = sorted(SITE_DIR.glob("*.html"))

    if not html_files:
        print("No .html files found. Run this script from your site root.")
        return

    print("Applying changes\n" if apply else "Dry run — no files will be changed\n")

    for path in html_files:
        process_file(path, apply)

    if not apply:
        print("\nThis was a dry run. Review the list above, then re-run with --apply.")


if __name__ == "__main__":
    main()
