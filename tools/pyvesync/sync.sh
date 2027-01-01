#!/usr/bin/env bash
# Regenerate src/generated, test/fixtures/pyvesync and test/fixtures/shared from a pyvesync release.
# Usage: tools/pyvesync/sync.sh [version-or-ref]
#   PYVESYNC_SRC   use an existing checkout instead of cloning
#   PYVESYNC_REPO  git URL to clone (default https://github.com/webdjoe/pyvesync.git)
#   PYTHON         interpreter to build the venv with (must be >= 3.12)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
ref="${1:-$(tr -d '[:space:]' < "$here/PIN")}"
repo="${PYVESYNC_REPO:-https://github.com/webdjoe/pyvesync.git}"

export TZ=UTC PYTHONHASHSEED=0 PYTHONDONTWRITEBYTECODE=1 PYTHONUTF8=1 LC_ALL=C.UTF-8
unset PYTHONPATH PYTHONSTARTUP PYTEST_ADDOPTS PYTEST_PLUGINS

work="$(mktemp -d "${TMPDIR:-/tmp}/pyvesync-sync.XXXXXX")"
trap 'rm -rf "${work:?}"' EXIT

if [[ -n "${PYVESYNC_SRC:-}" ]]; then
  src="$(cd "$PYVESYNC_SRC" && pwd)"
  echo "Using pyvesync checkout at $src"
else
  src="$work/pyvesync"
  echo "Fetching pyvesync $ref"
  git init -q "$src"
  git -C "$src" remote add origin "$repo"
  if ! git -C "$src" fetch -q --depth 1 origin "$ref" 2>/dev/null; then
    # Abbreviated SHAs cannot be fetched directly.
    git -C "$src" fetch -q --tags origin '+refs/heads/*:refs/remotes/origin/*'
    git -C "$src" -c advice.detachedHead=false checkout -q "$ref"
  else
    git -C "$src" -c advice.detachedHead=false checkout -q FETCH_HEAD
  fi
fi

venv="$work/venv"
ok_python() { "$1" -c 'import sys; sys.exit(sys.version_info < (3, 12))' >/dev/null 2>&1; }

if [[ -z "${PYTHON:-}" ]] && command -v uv >/dev/null 2>&1; then
  uv venv -q --python '>=3.12' "$venv"
  install() { uv pip install -q --python "$venv/bin/python" "$@"; }
else
  py="${PYTHON:-}"
  if [[ -z "$py" ]]; then
    for cand in python3 python3.14 python3.13 python3.12 python; do
      if command -v "$cand" >/dev/null 2>&1 && ok_python "$cand"; then py="$cand"; break; fi
    done
  fi
  if [[ -z "$py" ]] || ! ok_python "$py"; then
    echo "Python >= 3.12 is required (install uv or set PYTHON)" >&2
    exit 1
  fi
  "$py" -m venv "$venv"
  install() { "$venv/bin/python" -m pip install -q --disable-pip-version-check "$@"; }
fi

# Runtime dependencies plus what the test suite imports; linters and type checkers are skipped.
"$venv/bin/python" - "$src" > "$work/requirements.txt" <<'PY'
import re, sys, tomllib
from pathlib import Path
src = Path(sys.argv[1])
project = tomllib.loads((src / 'pyproject.toml').read_text())['project']
reqs = list(project.get('dependencies', []))
dev = list(project.get('optional-dependencies', {}).get('dev', []))
if not dev and (src / 'requirements-dev.txt').exists():
    dev = [l.strip() for l in (src / 'requirements-dev.txt').read_text().splitlines()]
skip = {'ruff', 'pylint', 'mypy', 'pre-commit', 'tox', 'black', 'pytest-cov', 'coverage', 'flake8', 'isort'}
name = lambda r: re.split(r'[\s\[<>=!~;]', r, maxsplit=1)[0].lower()
reqs += [r for r in dev if r and not r.startswith(('#', '-')) and name(r) not in skip]
have = {name(r) for r in reqs}
reqs += [r for r in ('pytest', 'pyyaml', 'requests', 'tzdata') if r not in have]
print('\n'.join(reqs))
PY
install -r "$work/requirements.txt"

"$venv/bin/python" "$here/gen_static.py" "$src" "$root"
"$venv/bin/python" "$here/record_traces.py" "$src" "$root"
"$venv/bin/python" "$here/gen_shared_golden.py" "$src" "$root"
"$venv/bin/python" "$here/gen_core_golden.py" "$src" "$root"
