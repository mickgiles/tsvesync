#!/usr/bin/env python3
"""Print a Markdown summary of regenerated files that differ from git HEAD.

Usage: python3 drift_summary.py <tsvesync root> <pyvesync ref> [sync log] [--failed]
Prints nothing when there is no difference. With --failed, describes a failed regeneration.
"""

import json
import os
import subprocess
import sys
from pathlib import Path

PATHS = ["src/generated", "test/fixtures/pyvesync", "test/fixtures/shared"]
UPSTREAM = f"https://github.com/{os.environ.get('UPSTREAM') or 'webdjoe/pyvesync'}"
CORE = "test/fixtures/shared/core.json"
failed = "--failed" in sys.argv
args = [a for a in sys.argv[1:] if a != "--failed"]
root = Path(args[0]).resolve()
ref = args[1]
log = Path(args[2]).read_text(errors="replace") if len(args) > 2 and Path(args[2]).exists() else ""


def git(*args):
    return subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, check=True).stdout


def old(path):
    r = subprocess.run(["git", "-C", str(root), "show", f"HEAD:{path}"], capture_output=True, text=True)
    return r.stdout if r.returncode == 0 else None


def new(path):
    p = root / path
    return p.read_text(encoding="utf-8") if p.exists() else None


def load(text):
    try:
        return json.loads(text) if text else {}
    except ValueError:
        return {}


def keyed(doc):
    if isinstance(doc.get("traces"), list):
        return {t["id"]: t for t in doc["traces"]}
    return doc


def known(commit):
    return commit if commit and commit != "unknown" else None


def review(before, target):
    """Compare link and the reminder to read what the generated tests cannot cover."""
    pin = (old("tools/pyvesync/PIN") or new("tools/pyvesync/PIN") or "").strip()
    base = known(before.get("commit")) or pin
    link = f"[Compare upstream changes]({UPSTREAM}/compare/{base}...{target})" if base else f"[Upstream commits]({UPSTREAM}/commits/{target})"
    files = " and ".join(f"[`{n}`]({UPSTREAM}/blob/{target}/src/pyvesync/{n})" for n in ("auth.py", "vesync.py"))
    return [
        f"{link}.",
        "",
        f"**Review the upstream changes by hand, especially in {files}.** The generated traces cover only the "
        "flows they script, so new endpoints, login steps or options can pass `npm test` unnoticed.",
        "",
    ]


before = load(old("test/fixtures/pyvesync/manifest.json"))
if failed:
    print("\n".join([
        f"Regenerating from pyvesync **{ref}** failed. The generator in `tools/pyvesync` likely needs an update.",
        "",
        *review(before, ref),
        "```",
        log.strip()[-6000:],
        "```",
    ]))
    sys.exit(0)

status = [line for line in git("status", "--porcelain", "--untracked-files=all", "--", *PATHS).splitlines() if line]
if not status:
    sys.exit(0)

numstat = {}
for line in git("diff", "--numstat", "HEAD", "--", *PATHS).splitlines():
    add, rem, path = line.split("\t", 2)
    numstat[path] = (add, rem)

after = load(new("test/fixtures/pyvesync/manifest.json"))
out = [
    f"Regenerating from pyvesync **{ref}** (`{after.get('commit', '?')[:12]}`) changes files last generated "
    f"from pyvesync **{before.get('pyvesyncVersion', '?')}** (`{before.get('commit', '?')[:12]}`).",
    "",
    *review(before, known(after.get("commit")) or ref),
    "| File | Change | Lines +/- | Entries added / removed / changed |",
    "| --- | --- | --- | --- |",
]
details = []
core_changed = False
for line in status:
    code, path = line[:2].strip(), line[3:].strip('"')
    kind = {"M": "modified", "D": "deleted", "A": "added", "??": "added"}.get(code, code)
    add, rem = numstat.get(path, (str(len((new(path) or "").splitlines())), "0"))
    counts = ""
    if path.endswith(".json") and not path.endswith("manifest.json"):
        a, b = keyed(load(old(path))), keyed(load(new(path)))
        added = [k for k in b if k not in a]
        removed = [k for k in a if k not in b]
        changed = [k for k in b if k in a and a[k] != b[k]]
        counts = f"{len(added)} / {len(removed)} / {len(changed)}"
        if path == CORE:
            head = [{k: v for k, v in load(t).items() if k not in ("traces", "commit", "pyvesyncVersion")}
                    for t in (old(path), new(path))]
            core_changed = bool(added or removed or changed) or head[0] != head[1]
        rows = [
            f"- {sign} `{k}`" for sign, ks in (("added", added), ("removed", removed), ("changed", changed)) for k in ks
        ]
        if rows:
            more = [f"- ... and {len(rows) - 25} more"] if len(rows) > 25 else []
            details += ["", f"<details><summary>{path}</summary>", "", *rows[:25], *more, "", "</details>"]
    out.append(f"| `{path}` | {kind} | +{add} -{rem} | {counts} |")
if core_changed:
    out += ["", f"Login or client behavior changed (`{CORE}`). `test/shared/core-golden.test.ts` shows where tsvesync differs."]
out += details
out += [
    "",
    "To update:",
    "",
    "Read the upstream changes linked above, then:",
    "",
    "```bash",
    f"echo {ref} > tools/pyvesync/PIN",
    "tools/pyvesync/sync.sh",
    "npm test",
    "```",
]
if log.strip():
    out += ["", "<details><summary>Generator output</summary>", "", "```", log.strip()[-4000:], "```", "", "</details>"]
print("\n".join(out)[:60000])
