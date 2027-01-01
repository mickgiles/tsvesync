#!/usr/bin/env python3
"""Record contract-test fixtures from pyvesync's test suite plus synthetic traces.

Usage: python record_traces.py <pyvesync checkout> <tsvesync root> [--only recorded|synthetic] [-k EXPR]
Writes test/fixtures/pyvesync/{manifest,devices,<family>}.json
"""

import argparse
import os
import sys

# Determinism: fixed hash seed (tests iterate over sets) and UTC.
if os.environ.get("PYTHONHASHSEED") != "0" or os.environ.get("TZ") != "UTC":
    env = dict(os.environ, PYTHONHASHSEED="0", TZ="UTC", PYTHONDONTWRITEBYTECODE="1")
    os.execve(sys.executable, [sys.executable, *sys.argv], env)
sys.dont_write_bytecode = True

import collections  # noqa: E402
import contextlib  # noqa: E402
import io  # noqa: E402
import json  # noqa: E402
import logging  # noqa: E402
import re  # noqa: E402
import subprocess  # noqa: E402
import tempfile  # noqa: E402
import tomllib  # noqa: E402
import warnings  # noqa: E402
from pathlib import Path  # noqa: E402

ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument("checkout")
ap.add_argument("root")
ap.add_argument("--only", choices=["recorded", "synthetic"], help="generate only one kind of trace")
ap.add_argument("-k", dest="keyword", help="pytest -k filter (debugging)")
ap.add_argument("-v", "--verbose", action="store_true", help="list every skipped trace")
opts = ap.parse_args()

checkout = Path(opts.checkout).resolve()
root = Path(opts.root).resolve()
tests_dir = checkout / "src" / "tests"
sys.path[:0] = [str(checkout / "src"), str(tests_dir), str(Path(__file__).resolve().parent)]
warnings.simplefilter("ignore")

import pytest  # noqa: E402

import trace_core as core  # noqa: E402
from trace_core import REC, dumps  # noqa: E402

core.instrument()

import call_json  # noqa: E402,F401  (import order matters for shared defaults upstream)
from defaults import TestDefaults  # noqa: E402
from pyvesync import VeSync  # noqa: E402

import driver  # noqa: E402
import synthetic  # noqa: E402

synthetic.load_sources()


def default_manager():
    m = VeSync(TestDefaults.email, TestDefaults.password)
    m.time_zone = TestDefaults.time_zone
    m.auth._token = TestDefaults.token
    m.auth._account_id = TestDefaults.account_id
    return core.manager_info(m)


MANAGER = default_manager()


def test_id(item):
    parts = item.nodeid.split("::")
    parts[0] = Path(parts[0]).stem
    return "::".join(parts)


class Plugin:
    def __init__(self):
        self.traces = []
        self.skipped = []
        self.failed = []
        self.passed = 0
        self.idle = 0
        self.outcome = {}

    def pytest_collection_finish(self, session):
        prefix = str(tests_dir)
        for module in list(sys.modules.values()):
            f = getattr(module, "__file__", None) or ""
            if f and str(Path(f).resolve()).startswith(prefix):
                core.freeze_module(module, track=False)

    @pytest.hookimpl(wrapper=True)
    def pytest_runtest_protocol(self, item, nextitem):
        REC.reset()
        REC.active = True
        core.Clock.now = float(core.FIXED_NOW)
        try:
            return (yield)
        finally:
            REC.active = False
            self.collect(item)
            REC.reset()

    def pytest_runtest_logreport(self, report):
        if report.failed:
            self.outcome[report.nodeid] = "failed"
        elif report.skipped:
            self.outcome.setdefault(report.nodeid, "skipped")
        elif report.when == "call":
            self.outcome.setdefault(report.nodeid, "passed")

    def collect(self, item):
        tid = test_id(item)
        outcome = self.outcome.get(item.nodeid, "passed")
        if outcome == "failed":
            self.failed.append(tid)
        elif outcome == "passed":
            self.passed += 1
        n = 0
        for tr in REC.traces.values():
            if not tr.touched:
                continue
            if REC.test_skip:
                tr.fail(REC.test_skip)
            if outcome == "failed":
                tr.skip = "upstream test failed"
            elif outcome == "skipped":
                continue
            n += 1
            name = tid if n == 1 else f"{tid}#{n}"
            if tr.skip:
                self.skipped.append((name, tr.skip))
            else:
                self.traces.append((tr.family, REC.export(tr, name, MANAGER), tr.meta))
        if n == 0:
            self.idle += 1


def run_pytest():
    plugin = Plugin()
    args = [
        str(tests_dir),
        "-c",
        str(checkout / "pyproject.toml"),
        "--rootdir",
        str(checkout),
        "-o",
        "log_cli=false",
        "-o",
        "addopts=",
        "-q",
        "--tb=short",
        "-p",
        "no:cacheprovider",
        "-W",
        "ignore",
        "--color=no",
    ]
    if opts.keyword:
        args += ["-k", opts.keyword]
    buf = io.StringIO()
    cwd = os.getcwd()
    with tempfile.TemporaryDirectory() as tmp:
        os.chdir(tmp)
        try:
            with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
                code = pytest.main(args, plugins=[plugin])
        finally:
            os.chdir(cwd)
    if code not in (0, 1):
        sys.stderr.write(buf.getvalue())
        sys.exit(f"pytest exited with {code}")
    if code == 1:
        sys.stderr.write(buf.getvalue()[-6000:])
    return plugin


def write_atomic(path, text):
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def family_doc(family, traces):
    body = ",\n".join(dumps(t) for t in traces)
    return (
        f'{{"family":{dumps(family)},\n"manager":{dumps(MANAGER)},\n"raises":false,\n"traces":[\n'
        + body
        + ("\n" if traces else "")
        + "]}\n"
    )


def main():
    plugin = Plugin()
    if opts.only != "synthetic":
        plugin = run_pytest()
    logging.disable(logging.CRITICAL)

    drv = driver.Driver(MANAGER)
    recorded = []
    for fam, t, meta in plugin.traces:
        why = driver.verify(drv, t, meta)
        if why:
            plugin.skipped.append((t["id"], f"replay diverges ({why})"))
        else:
            recorded.append((fam, t))
    devices, synth = synthetic.generate(drv, traces=opts.only != "recorded")
    for _, t, meta in synth:
        why = driver.verify(drv, t, meta)
        if why:
            sys.exit(f"synthetic trace {t['id']} does not replay: {why}")
    drv.close()

    by_family = {f: [] for f in core.FAMILY_MODULES}
    seen = set()
    dupes = 0
    for fam, t in recorded + [(f, t) for f, t, _ in synth]:
        key = dumps({k: v for k, v in t.items() if k != "id"})
        if key in seen:
            dupes += 1
            continue
        seen.add(key)
        by_family[fam].append(t)

    out = root / "test" / "fixtures" / "pyvesync"
    out.mkdir(parents=True, exist_ok=True)
    version = tomllib.loads((checkout / "pyproject.toml").read_text())["project"]["version"]
    try:
        commit = subprocess.check_output(
            ["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True, stderr=subprocess.DEVNULL
        ).strip()
    except Exception:
        commit = "unknown"

    manifest = {"pyvesyncVersion": version, "commit": commit, "families": {}}
    total = 0
    print(f"pyvesync {version} ({commit[:12]})")
    print(f"{'family':<12}{'traces':>8}{'recorded':>10}{'synthetic':>11}{'steps':>8}{'KiB':>8}")
    for fam, traces in by_family.items():
        text = family_doc(fam, traces)
        write_atomic(out / f"{fam}.json", text)
        steps = sum(len(t["steps"]) for t in traces)
        ns = sum(t["id"].startswith("synthetic::") for t in traces)
        manifest["families"][fam] = {"traces": len(traces), "steps": steps}
        size = len(text.encode())
        total += size
        print(f"{fam:<12}{len(traces):>8}{len(traces) - ns:>10}{ns:>11}{steps:>8}{size // 1024:>8}")
    text = "{\n" + ",\n".join(f"{dumps(k)}:{dumps(v)}" for k, v in devices.items()) + "\n}\n"
    write_atomic(out / "devices.json", text)
    total += len(text.encode())
    write_atomic(out / "manifest.json", json.dumps(manifest, indent=2) + "\n")
    for stale in out.glob("*.json"):
        if stale.stem not in by_family and stale.stem not in ("devices", "manifest"):
            stale.unlink()
    print(f"{len(devices)} devices, {total / 1e6:.2f} MB written to {out}")
    print(f"{dupes} duplicate traces dropped")

    if opts.only != "synthetic":
        kept, skipped = len(recorded), len(plugin.skipped)
        print(
            f"\npytest: {plugin.passed} passed, {len(plugin.failed)} failed; "
            f"{kept} traces recorded, {skipped} skipped ({plugin.idle} tests made no device calls)"
        )
        groups = collections.defaultdict(list)
        for name, why in plugin.skipped:
            groups[re.sub(r" \(.*\)$", "", why) if not why.startswith("manager-level") else why].append((name, why))
        for why, items in sorted(groups.items(), key=lambda kv: (-len(kv[1]), kv[0])):
            print(f"  {len(items):>5}  {why}")
            for name, full in items if opts.verbose else items[:3]:
                detail = full[len(why) :].strip()
                print(f"         {name}" + (f" {detail}" if detail else ""))
            if not opts.verbose and len(items) > 3:
                print(f"         ... {len(items) - 3} more (-v to list)")


main()
