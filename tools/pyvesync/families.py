"""The device families of pyvesync.device_map that these generators know.

Every generator calls check_families() so that a family added upstream stops the run
instead of being left out of the generated data.
"""

import sys
from collections.abc import Mapping

# Fixture family -> prefix of the `<prefix>_modules` list in pyvesync.device_map.
FAMILY_MODULES = {
    "purifier": "purifier",
    "humidifier": "humidifier",
    "fan": "fan",
    "bulb": "bulb",
    "outlet": "outlet",
    "switch": "switch",
    "thermostat": "thermostat",
    "fryer": "air_fryer",
}

# Same search order as pyvesync.device_map.get_device_config.
LOOKUP_ORDER = ["outlet", "switch", "bulb", "fan", "purifier", "humidifier", "air_fryer", "thermostat"]


def _is_entry(v):
    return hasattr(v, "setup_entry") and hasattr(v, "class_name")


def _entries(v, depth=0):
    """Device map entries held by a module-level value."""
    if _is_entry(v) and not isinstance(v, type):
        yield v
    elif depth < 3:
        if isinstance(v, Mapping):
            v = list(v.values())
        if isinstance(v, (list, tuple)):
            for x in v:
                yield from _entries(x, depth + 1)


def check_families(device_map):
    """Exit with an explanation when device_map holds families or entries the generators would skip."""
    known = {f"{m}_modules" for m in FAMILY_MODULES.values()}
    names = vars(device_map)
    unknown = [
        n for n, v in names.items()
        if n.endswith("_modules") and not n.startswith("_") and n not in known and isinstance(v, (list, tuple, Mapping))
    ]
    missing = sorted(n for n in known if n not in names)

    covered = {id(e) for n in known - set(missing) for e in names[n]}
    covered_keys = {e.setup_entry for n in known - set(missing) for e in names[n]}
    stray = {}
    for n, v in names.items():
        if n in known or n in unknown or n.startswith("__"):
            continue
        extra = [e.setup_entry for e in _entries(v) if id(e) not in covered and e.setup_entry not in covered_keys]
        if extra:
            stray[n] = extra

    problems = []
    if unknown:
        problems.append(f"unknown device families: {', '.join(sorted(unknown))}")
    for n, extra in sorted(stray.items()):
        problems.append(f"{n} holds entries outside the known families: {', '.join(map(str, extra[:5]))}")
    if missing:
        problems.append(f"device families no longer present: {', '.join(missing)}")

    if problems:
        sys.exit(
            "ERROR: pyvesync.device_map does not match the families known to tools/pyvesync:\n"
            + "".join(f"  - {p}\n" for p in problems)
            + "Update FAMILY_MODULES and LOOKUP_ORDER in tools/pyvesync/families.py "
            "(and SOURCES in synthetic.py), then port the new drivers."
        )
