"""Recording machinery shared by the pytest plugin and the synthetic generator.

Import this module only after `<pyvesync>/src` and `<pyvesync>/src/tests` are on sys.path.
"""

from __future__ import annotations

import contextvars
import copy
import dataclasses
import datetime as _dt
import enum
import functools
import importlib
import inspect
import json
import logging
import math
import pkgutil
import sys
import time as _time
import types
from collections.abc import Mapping
from unittest import mock

import orjson
from mashumaro.mixins.orjson import DataClassORJSONMixin

import pyvesync
from pyvesync import VeSync, device_map
from pyvesync.base_devices.vesyncbasedevice import DeviceState, VeSyncBaseDevice
from pyvesync.models.vesync_models import ResponseDeviceDetailsModel, ResponseDeviceListModel
from pyvesync.utils.colors import HSV, RGB, Color
from pyvesync.utils.helpers import Helpers, Timer

from families import FAMILY_MODULES, check_families

FIXED_NOW = 1798804800  # 2027-01-01T12:00:00Z

check_families(device_map)

VOLATILE = {
    "traceId": "<traceId>",
    "terminalId": "<terminalId>",
    "mobileId": "<mobileId>",
    "mobileID": "<mobileId>",
}

STATE_EXCLUDE = {"device", "features", "last_update_ts"}
# Of the VeSyncBaseDevice members only these describe capabilities; the rest is identity or bookkeeping.
BASE_KEEP = {"features", "pid"}
DEVICE_EXCLUDE = {
    "state",
    "manager",
    "last_response",
    "request_keys",
    "is_on",
    "sync_chambers",
    "work_chamber",
    "ready_start",
} | (set(vars(VeSyncBaseDevice)) - BASE_KEEP)
# Base attributes left out of capabilities; a test changing one cannot be expressed as a seed.
BASE_HIDDEN = [
    s
    for s in VeSyncBaseDevice.__slots__
    if not s.startswith("_") and s not in BASE_KEEP | {"state", "manager", "last_response"}
]
# Settable properties that only alias another settable property.
SEED_ALIASES = {"hsv", "rgb"}
# Setting the key has a side effect on the value, so the value must follow it in a seed.
SEED_FOLLOWERS = {"cook_status": "last_timestamp"}


class Unserializable(Exception):
    pass


# --------------------------------------------------------------------------- names / families


@functools.lru_cache(maxsize=None)
def camel(name: str) -> str:
    head, *rest = name.split("_")
    return head + "".join(p[:1].upper() + p[1:] for p in rest)


def map_entries():
    """Yield (family, entry) for every device map entry."""
    for family, mod in FAMILY_MODULES.items():
        for entry in getattr(device_map, f"{mod}_modules", []):
            yield family, entry


_FAMILY_BY_ENTRY = {id(e): fam for fam, e in map_entries()}


def family_of(entry):
    fam = _FAMILY_BY_ENTRY.get(id(entry))
    if fam:
        return fam
    for f, e in map_entries():
        if e.setup_entry == getattr(entry, "setup_entry", None):
            return f
    return None


# --------------------------------------------------------------------------- clock


class Clock:
    now = float(FIXED_NOW)


def _frozen_time():
    return Clock.now


class _FrozenMeta(type):
    def __instancecheck__(cls, obj):
        return isinstance(obj, _dt.datetime)

    def __subclasscheck__(cls, sub):
        return issubclass(sub, _dt.datetime)


class FrozenDatetime(_dt.datetime, metaclass=_FrozenMeta):
    @classmethod
    def now(cls, tz=None):
        return _dt.datetime.fromtimestamp(Clock.now, tz)

    @classmethod
    def utcnow(cls):
        return _dt.datetime.fromtimestamp(Clock.now, _dt.UTC).replace(tzinfo=None)

    @classmethod
    def today(cls):
        return _dt.datetime.fromtimestamp(Clock.now)


class _FrozenTimeModule(types.ModuleType):
    def __init__(self):
        super().__init__("time")
        self.time = _frozen_time
        self.time_ns = lambda: int(Clock.now * 1e9)

    def __getattr__(self, name):
        return getattr(_time, name)


FROZEN_TIME = _FrozenTimeModule()
CLOCK_SLOTS = []  # (module, attr) holding a clock in pyvesync


def freeze_module(module, track=True):
    for name, val in list(vars(module).items()):
        repl = None
        if val is _dt.datetime:
            repl = FrozenDatetime
        elif val is _time:
            repl = FROZEN_TIME
        elif val is _time.time:
            repl = _frozen_time
        if repl is not None:
            setattr(module, name, repl)
            if track:
                CLOCK_SLOTS.append((module, name, repl))


def is_clock_patch(target, attr):
    if target is FROZEN_TIME and attr == "time":
        return True
    return any(m is target and a == attr for m, a, _ in CLOCK_SLOTS)


def patched_now(device):
    """Return the time a test forced on a clock the device's code reads, or None."""
    mods = {c.__module__ for c in type(device).__mro__} | {c.__module__ for c in type(device.state).__mro__}
    for module, attr, repl in CLOCK_SLOTS:
        cur = vars(module).get(attr)
        if cur is repl:
            continue
        if module.__name__ not in mods and not module.__name__.startswith("pyvesync.utils"):
            continue
        if repl is FrozenDatetime:
            val = _mock_value(getattr(cur, "now", None))
            if isinstance(val, _dt.datetime):
                return val.timestamp()
        else:
            val = _mock_value(cur)
            if isinstance(val, (int, float)):
                return float(val)
        raise Unserializable("unsupported clock patch")
    if FROZEN_TIME.time is not _frozen_time:
        val = _mock_value(FROZEN_TIME.time)
        if isinstance(val, (int, float)):
            return float(val)
        raise Unserializable("unsupported clock patch")
    return None


def _mock_value(fn):
    if isinstance(fn, mock.NonCallableMock):
        return fn._mock_return_value
    try:
        return fn()
    except Exception:
        return None


def num_time(t):
    return int(t) if float(t).is_integer() else t


# --------------------------------------------------------------------------- serialization


def _sort_key(v):
    return (type(v).__name__, v if isinstance(v, (int, float, str)) else json.dumps(v, sort_keys=True))


def ser(v, tag=False):
    if isinstance(v, enum.Enum):
        return ser(v.value, tag)
    if v is None or isinstance(v, (bool, str)):
        return v if v is None or isinstance(v, bool) else str(v)
    if isinstance(v, int):
        return int(v)
    if isinstance(v, float):
        if math.isnan(v) or math.isinf(v):
            raise Unserializable(f"non-finite float {v}")
        return float(v)
    if isinstance(v, mock.NonCallableMock):
        raise Unserializable("mock object")
    if isinstance(v, _dt.datetime):
        if v.tzinfo is None:
            v = v.replace(tzinfo=_dt.UTC)
        return num_time(v.timestamp())
    if isinstance(v, (list, tuple)):
        return [ser(x, tag) for x in v]
    if isinstance(v, (set, frozenset)):
        return sorted((ser(x, tag) for x in v), key=_sort_key)
    if isinstance(v, Mapping):
        out = {}
        for k, x in v.items():
            k = ser(k)
            if isinstance(k, (list, dict)):
                raise Unserializable("complex dict key")
            out[k if isinstance(k, str) else json.dumps(k)] = ser(x, tag)
        return out
    if isinstance(v, Timer):
        d = {
            "id": ser(v.id),
            "timerDuration": ser(v.timer_duration),
            "action": ser(v.action),
            "timeRemaining": ser(v.time_remaining),
            "status": ser(v.status),
        }
    elif isinstance(v, Color):
        d = {"hsv": ser(v.hsv), "rgb": ser(v.rgb)}
    elif isinstance(v, (RGB, HSV)):
        d = {k: ser(x) for k, x in v.to_dict().items()}
    elif dataclasses.is_dataclass(v) and not isinstance(v, type):
        d = {camel(f.name): ser(getattr(v, f.name), tag) for f in dataclasses.fields(v)}
    else:
        raise Unserializable(f"cannot serialize {type(v).__name__}")
    return {"__type": type(v).__name__, **d} if tag else d


def coercible_leaves(v, path=()):
    """Paths of str-enum leaves that pyvesync may read as int/bool (e.g. DeviceStatus.ON in an int field)."""
    if isinstance(v, dict):
        for k, x in v.items():
            yield from coercible_leaves(x, (*path, k))
    elif isinstance(v, (list, tuple)):
        for i, x in enumerate(v):
            yield from coercible_leaves(x, (*path, i))
    elif isinstance(v, enum.Enum) and isinstance(v.value, str):
        cls = type(v)
        if "__int__" in vars(cls) or "__bool__" in vars(cls):
            yield path, v


def with_leaves(body, leaves, conv):
    out = copy.deepcopy(body)
    for path, val in leaves:
        node = out
        for k in path[:-1]:
            node = node[k]
        node[path[-1]] = conv(val)
    return out


def scrub(v):
    if isinstance(v, dict):
        return {k: (VOLATILE[k] if k in VOLATILE else scrub(x)) for k, x in v.items()}
    if isinstance(v, list):
        return [scrub(x) for x in v]
    return v


def _check_json(v):
    if isinstance(v, mock.NonCallableMock):
        raise Unserializable("mock object in body")
    if isinstance(v, dict):
        for x in v.values():
            _check_json(x)
    elif isinstance(v, (list, tuple)):
        for x in v:
            _check_json(x)


def wire(v, do_scrub=True):
    """Plain JSON copy of a request/response body, as it would go over the wire."""
    if v is None:
        return None
    if isinstance(v, mock.NonCallableMock):
        raise Unserializable("mock object in body")
    try:
        if isinstance(v, DataClassORJSONMixin):
            v = v.to_dict()
        _check_json(v)
        out = orjson.loads(orjson.dumps(v, option=orjson.OPT_NON_STR_KEYS))
    except (TypeError, orjson.JSONEncodeError) as e:
        raise Unserializable(f"body is not JSON: {e}") from e
    return scrub(out) if do_scrub else out


def dumps(v):
    return json.dumps(v, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def diff(before, after):
    return {k: v for k, v in after.items() if k not in before or dumps(before[k]) != dumps(v)}


# --------------------------------------------------------------------------- introspection


def is_deprecated(obj):
    if isinstance(obj, property):
        obj = obj.fget
    if obj is None:
        return False
    if getattr(obj, "__deprecated__", None) is not None:
        return True
    doc = getattr(obj, "__doc__", None) or ""
    return "Deprecated:" in doc or doc.strip().lower().startswith("deprecated")


def class_members(cls):
    """name -> raw class attribute, base classes first, in definition order."""
    out = {}
    for c in reversed(cls.__mro__):
        if c.__module__.startswith("pyvesync"):
            for k, v in vars(c).items():
                out[k] = v
    return out


@functools.lru_cache(maxsize=None)
def _layout(cls, is_state):
    """(public names, writable names, private slots)."""
    exclude = STATE_EXCLUDE if is_state else DEVICE_EXCLUDE
    public, writable, private = [], set(), []
    for name, val in class_members(cls).items():
        if isinstance(val, types.MemberDescriptorType):
            if name.startswith("_"):
                if "exclude_serialization" not in name and "base_exclusions" not in name:
                    private.append(name)
                continue
            if name in exclude:
                continue
            public.append(name)
            writable.add(name)
        elif isinstance(val, property):
            if name.startswith("_") or name in exclude or is_deprecated(val):
                continue
            public.append(name)
            if val.fset is not None and name not in SEED_ALIASES:
                writable.add(name)
    return public, writable, private


class _quiet:
    def __enter__(self):
        self.prev = logging.root.manager.disable
        logging.disable(logging.CRITICAL)

    def __exit__(self, *a):
        logging.disable(self.prev)


_MISSING = object()


def snapshot(obj, is_state=True):
    """Return {python_name: serialized} for public attributes and properties."""
    public, _, _ = _layout(type(obj), is_state)
    names = public
    extra = getattr(obj, "__dict__", None)
    if extra:
        exclude = STATE_EXCLUDE if is_state else DEVICE_EXCLUDE
        names = public + [k for k in extra if k not in public and not k.startswith("_") and k not in exclude]
    out = {}
    with _quiet():
        for name in names:
            val = getattr(obj, name, _MISSING)
            if val is _MISSING or isinstance(val, (DeviceState, VeSyncBaseDevice)):
                continue
            if not is_state and callable(val):
                continue
            out[name] = ser(val)
    return out


def camelize(d):
    return {camel(k): v for k, v in d.items()}


def private_snapshot(obj, is_state=True):
    _, _, private = _layout(type(obj), is_state)
    out = {}
    hidden = private if is_state else [*private, *BASE_HIDDEN]
    for name in hidden:
        val = getattr(obj, name, None)
        try:
            out[name] = dumps(ser(val))
        except Unserializable:
            out[name] = repr(val)
    return out


def seed_diff(obj, before, after, is_state=True):
    _, writable, _ = _layout(type(obj), is_state)
    extra = getattr(obj, "__dict__", {}) or {}
    changed = {k: v for k, v in diff(before, after).items() if k in writable or k in extra}
    members = class_members(type(obj))
    # Properties first: their setters may have side effects on plain attributes.
    ordered = {k: v for k, v in changed.items() if isinstance(members.get(k), property)}
    ordered.update({k: v for k, v in changed.items() if k not in ordered})
    for k, follower in SEED_FOLLOWERS.items():
        if k in ordered and follower in after:
            ordered.pop(follower, None)
            ordered[follower] = after[follower]
    return ordered


# --------------------------------------------------------------------------- arguments


def bind_args(sig, args, kwargs):
    """Fold a call into (positional list, kw-only dict)."""
    try:
        bound = sig.bind(None, *args, **kwargs)
    except TypeError as e:
        raise Unserializable(f"arguments do not match signature: {e}") from e
    params = list(sig.parameters.values())[1:]
    pos, kw = [], {}
    for p in params:
        given = p.name in bound.arguments
        val = bound.arguments.get(p.name, p.default)
        if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD):
            s = ser(val, True)
            is_def = p.default is not p.empty and (not given or dumps(s) == dumps(ser(p.default, True)))
            pos.append((s, is_def))
        elif p.kind is p.VAR_POSITIONAL:
            if given:
                pos.extend((ser(x, True), False) for x in val)
        elif p.kind is p.KEYWORD_ONLY:
            if given:
                s = ser(val, True)
                if p.default is p.empty or dumps(s) != dumps(ser(p.default, True)):
                    kw[camel(p.name)] = s
        elif p.kind is p.VAR_KEYWORD:
            if given:
                for k, x in val.items():
                    kw[camel(k)] = ser(x, True)
    # kwargs travel as one trailing options object in TypeScript, so keep every position before it.
    while pos and pos[-1][1] and not kw:
        pos.pop()
    return [s for s, _ in pos], kw


# --------------------------------------------------------------------------- recorder

_current = contextvars.ContextVar("trace_step", default=None)


def manager_info(m):
    def get(name):
        try:
            return getattr(m, name)
        except Exception:
            return None

    return {
        "token": get("token"),
        "accountId": get("account_id"),
        "countryCode": get("country_code"),
        "region": get("current_region"),
        "timeZone": get("time_zone"),
    }


class Trace:
    def __init__(self, rec, device, entry, raw):
        self.rec = rec
        self.device = device
        self.entry = entry
        self.family = family_of(entry)
        self.raw = raw
        self.skip = None
        self.touched = False
        self.raises = rec.raises
        self.steps = []
        self.meta = []  # live Python values per step, for replay verification
        self.manager = None
        self.extra = getattr(device, "state_chamber_2", None) if getattr(device, "is_dual_chamber", False) else None
        self.state = self.state2 = self.dev = None
        self.priv = None
        self.initial = self.initial2 = self.caps = None
        if self.family is None:
            self.skip = "device not in a known family"
        elif raw is None:
            self.skip = "no raw device-list dict"
        elif id(entry) not in _FAMILY_BY_ENTRY:
            self.skip = "custom device map entry"
        elif getattr(entry, "class_name", None) != type(device).__name__:
            self.skip = "device class differs from map entry"
        if self.skip is None:
            try:
                self._capture()
                self.initial, self.initial2, self.caps = self.state, self.state2, self.dev
            except Exception as e:
                self.skip = f"unserializable state ({e})"

    def _capture(self):
        d = self.device
        self.state = snapshot(d.state)
        self.state2 = snapshot(self.extra) if self.extra is not None else None
        self.dev = snapshot(d, False)
        self.priv = self._priv()

    def _priv(self):
        d = self.device
        p = [private_snapshot(d.state), private_snapshot(d, False)]
        if self.extra is not None:
            p.append(private_snapshot(self.extra))
        return p

    def fail(self, reason):
        if self.skip is None:
            self.skip = reason


def tampering(device):
    """Detect monkeypatching done by plain assignment."""
    mgr = getattr(device, "manager", None)
    if not isinstance(mgr, VeSync):
        return "manager is not a VeSync instance"
    if not getattr(getattr(type(mgr), "async_call_api", None), "_trace_wrapped", False) or "async_call_api" in getattr(
        mgr, "__dict__", {}
    ):
        return "monkeypatches internals (async_call_api replaced)"
    for obj in (device, getattr(device, "state", None)):
        for k, v in (getattr(obj, "__dict__", None) or {}).items():
            if isinstance(v, mock.NonCallableMock) or callable(v):
                return f"monkeypatches internals ({k})"
    for c in type(device).__mro__:
        if c.__module__.startswith("pyvesync"):
            for k, v in vars(c).items():
                if isinstance(v, mock.NonCallableMock):
                    return f"monkeypatches internals ({c.__name__}.{k})"
    return None


class Step:
    def __init__(self, trace):
        self.trace = trace
        self.calls = []
        self.leaves = []


class Recorder:
    def __init__(self):
        self.traces = {}  # id(device) -> Trace
        self.raw_models = {}  # id(model) -> (model, raw)
        self.active = False
        self.test_skip = None
        self.raises = False
        self._init_depth = 0

    def reset(self):
        self.traces = {}
        self.raw_models = {}
        self.test_skip = None

    def trace_for(self, device):
        return self.traces.get(id(device))

    # ---- construction
    def remember(self, model, raw):
        self.raw_models[id(model)] = (model, raw)

    def constructed(self, device, details, entry):
        if not self.active:
            return
        hit = self.raw_models.get(id(details))
        raw = hit[1] if hit and hit[0] is details else None
        cache_clear = getattr(Helpers.get_device_attributes, "cache_clear", None)
        if cache_clear:
            cache_clear()
        self.traces[id(device)] = Trace(self, device, entry, raw)

    # ---- calls
    async def call(self, fn, name, sig, device, args, kwargs):
        cur = _current.get()
        if cur is not None:
            if cur.trace.device is not device:
                cur.trace.fail("call into another device")
            return await fn(device, *args, **kwargs)
        tr = self.trace_for(device) if self.active else None
        if tr is None:
            return await fn(device, *args, **kwargs)
        tr.touched = True
        if name.startswith("_"):
            tr.fail("calls private method directly")
        if tr.skip is None and self.test_skip:
            tr.fail(self.test_skip)
        if tr.skip is None:
            why = tampering(device)
            if why:
                tr.fail(why)
        if tr.skip:
            return await fn(device, *args, **kwargs)

        step = {"now": num_time(Clock.now)}
        saved = Clock.now
        try:
            forced = patched_now(device)
            if forced is not None:
                step["now"] = num_time(forced)
            seeds = self._seed(tr, step)
            mgr = manager_info(device.manager)
            if tr.manager is None:
                tr.manager = mgr
            elif mgr != tr.manager:
                tr.fail("manager settings changed between steps")
            pos, kw = bind_args(sig, args, kwargs)
        except Unserializable as e:
            tr.fail(f"unserializable args ({e})")
        except Exception as e:
            tr.fail(f"recorder error ({type(e).__name__}: {e})")
        if tr.skip:
            return await fn(device, *args, **kwargs)

        step["method"] = camel(name)
        step["args"] = pos
        if kw:
            step["kwargs"] = kw
        ctx = Step(tr)
        try:
            live_args = (copy.deepcopy(args), copy.deepcopy(kwargs))
        except Exception:
            live_args = (args, kwargs)
        meta = {"method": name, "args": live_args[0], "kwargs": live_args[1], "seeds": seeds, "leaves": ctx.leaves}
        step["calls"] = ctx.calls
        token = _current.set(ctx)
        try:
            result = await fn(device, *args, **kwargs)
        except BaseException as e:
            if isinstance(e, Exception):
                step["result"] = None
                step["error"] = type(e).__name__
            else:
                tr.fail(f"call aborted ({type(e).__name__})")
            raise
        else:
            try:
                step["result"] = ser(result)
            except Unserializable as e:
                tr.fail(f"unserializable result ({e})")
            return result
        finally:
            _current.reset(token)
            Clock.now = saved
            if tr.skip is None:
                try:
                    before, before2 = tr.state, tr.state2
                    tr._capture()
                    step["state"] = camelize(diff(before, tr.state))
                    if tr.extra is not None:
                        step["stateChamber2"] = camelize(diff(before2, tr.state2))
                    tr.steps.append(step)
                    tr.meta.append(meta)
                except Exception as e:
                    tr.fail(f"unserializable state ({e})")

    def _seed(self, tr, step):
        d = tr.device
        before, before2, dev_before, priv_before = tr.state, tr.state2, tr.dev, tr.priv
        tr._capture()
        s = seed_diff(d.state, before, tr.state)
        dv = seed_diff(d, dev_before, tr.dev, False)
        s2 = seed_diff(tr.extra, before2, tr.state2) if tr.extra is not None else {}
        if tr.priv != priv_before:
            if any(tr.priv[1].get(k) != priv_before[1].get(k) for k in BASE_HIDDEN):
                tr.fail("mutates device identity attributes")
                return []
            if not (s or dv or s2):
                tr.fail("mutates private attributes")
                return []
        live = []
        if s or dv or s2:
            seed = {"state": camelize(s), "device": camelize(dv)}
            if s2:
                seed["stateChamber2"] = camelize(s2)
            step["seed"] = seed
            for target, obj, part in (("device", d, dv), ("state", d.state, s), ("state2", tr.extra, s2)):
                for k in part:
                    live.append((target, k, copy.deepcopy(getattr(obj, k))))
        # Read-only properties moved by a seed are reported in the step's own state diff.
        tr.state = {**before, **s}
        if tr.extra is not None:
            tr.state2 = {**before2, **s2}
        return live

    async def api(self, target, real, manager, args, kwargs):
        async def forward():
            if real:
                return await target(manager, *args, **kwargs)
            return await target(*args, **kwargs)

        ctx = _current.get()
        if ctx is None:
            return await forward()
        tr = ctx.trace
        names = ["api", "method", "json_object", "headers", "device"]
        a = dict(zip(names, args))
        a.update(kwargs)
        call = {"path": a.get("api"), "method": a.get("method")}
        try:
            call["headers"] = wire(a.get("headers"))
            call["body"] = wire(a.get("json_object"))
        except Unserializable as e:
            tr.fail(f"unserializable request ({e})")
        if real:
            tr.fail("manager-level test (real async_call_api)")
            return await forward()
        ctx.calls.append(call)
        try:
            resp = await forward()
        except BaseException as e:
            if tr.raises and hasattr(e, "trace_response"):
                call["response"], call["status"] = e.trace_response
                ctx.leaves.append([])
            else:
                tr.fail("async_call_api raises")
            raise
        if isinstance(resp, mock.NonCallableMock) or not isinstance(resp, (tuple, list)) or len(resp) != 2:
            tr.fail("MagicMock or malformed API response")
            return resp
        body, status = resp
        try:
            if isinstance(status, mock.NonCallableMock) or not isinstance(status, int):
                raise Unserializable("bad status")
            call["response"] = wire(body)
            call["status"] = int(status)
            ctx.leaves.append(list(coercible_leaves(body)))
        except Unserializable:
            tr.fail("MagicMock or malformed API response")
        return resp

    def export(self, tr, tid, default_manager):
        out = {"id": tid, "setupEntry": tr.entry.setup_entry, "className": type(tr.device).__name__, "device": tr.raw}
        over = {k: v for k, v in (tr.manager or {}).items() if default_manager.get(k) != v}
        if over:
            out["manager"] = over
        if tr.raises:
            out["raises"] = True
        out["initialState"] = camelize(tr.initial)
        if tr.extra is not None:
            out["initialStateChamber2"] = camelize(tr.initial2)
        out["capabilities"] = camelize(tr.caps)
        out["steps"] = tr.steps
        return out


REC = Recorder()


# --------------------------------------------------------------------------- instrumentation


def import_all():
    for info in pkgutil.walk_packages(pyvesync.__path__, "pyvesync."):
        importlib.import_module(info.name)


def subclasses(cls):
    seen, stack = [], [cls]
    while stack:
        c = stack.pop(0)
        if c in seen:
            continue
        seen.append(c)
        stack.extend(c.__subclasses__())
    return seen


def _wrap_method(fn, name):
    sig = inspect.signature(fn)

    @functools.wraps(fn)
    async def wrapper(self, *args, **kwargs):
        return await REC.call(fn, name, sig, self, args, kwargs)

    wrapper._trace_wrapped = True
    return wrapper


def _wrap_private_sync(fn, name):
    @functools.wraps(fn)
    def wrapper(self, *args, **kwargs):
        if REC.active and REC.traces and _current.get() is None:
            caller = sys._getframe(1).f_globals.get("__name__", "")
            if not caller.startswith("pyvesync"):
                dev = self.device if isinstance(self, DeviceState) else self
                tr = REC.trace_for(dev)
                if tr is not None:
                    tr.fail("calls private method directly")
        return fn(self, *args, **kwargs)

    return wrapper


def _wrap_init(fn):
    @functools.wraps(fn)
    def wrapper(self, *args, **kwargs):
        REC._init_depth += 1
        try:
            fn(self, *args, **kwargs)
        finally:
            REC._init_depth -= 1
        if REC._init_depth == 0 and REC.active:
            details = args[0] if args else kwargs.get("details")
            entry = args[2] if len(args) > 2 else kwargs.get("feature_map")
            REC.constructed(self, details, entry)

    return wrapper


def _raw_copy(d):
    try:
        return wire(copy.deepcopy(d), do_scrub=False)
    except Exception:
        return None


def _api_wrapper(target, real):
    async def async_call_api(self, *args, **kwargs):
        return await REC.api(target, real, self, args, kwargs)

    async_call_api._trace_wrapped = True
    return async_call_api


def _owner_is_pyvesync(target):
    if isinstance(target, types.ModuleType):
        return target.__name__.startswith("pyvesync")
    mod = getattr(target if isinstance(target, type) else type(target), "__module__", "") or ""
    return mod.startswith("pyvesync")


def _note_patch(target, attr):
    if target is VeSync and attr == "async_call_api":
        cur = vars(VeSync)["async_call_api"]
        setattr(VeSync, "async_call_api", _api_wrapper(cur, False))
        return
    if not REC.active:
        return
    if is_clock_patch(target, attr):
        return
    if attr in ("ClientSession", "aiohttp"):
        REC.test_skip = REC.test_skip or "manager-level test (real async_call_api)"
        return
    if _owner_is_pyvesync(target):
        owner = getattr(target, "__name__", type(target).__name__)
        REC.test_skip = REC.test_skip or f"monkeypatches internals ({owner}.{attr})"


def instrument():
    import_all()
    for name, module in list(sys.modules.items()):
        if name.startswith("pyvesync") and module is not None:
            freeze_module(module)

    classes = []
    for c in subclasses(VeSyncBaseDevice) + subclasses(DeviceState):
        for b in c.__mro__:
            if b.__module__.startswith("pyvesync") and b not in classes:
                classes.append(b)
    for c in classes:
        is_dev = issubclass(c, VeSyncBaseDevice)
        for name, val in list(vars(c).items()):
            if not inspect.isfunction(val):
                continue
            if name == "__init__" and is_dev:
                setattr(c, name, _wrap_init(val))
            elif name.startswith("__"):
                continue
            elif inspect.iscoroutinefunction(val):
                setattr(c, name, _wrap_method(val, name))
            elif name.startswith("_"):
                setattr(c, name, _wrap_private_sync(val, name))

    # mashumaro swaps in its compiled from_dict on first use, so trigger that before wrapping.
    sample = {
        "deviceRegion": "US",
        "isOwner": True,
        "deviceName": "x",
        "cid": "x",
        "connectionType": "x",
        "deviceType": "x",
        "type": "x",
        "configModule": "x",
    }
    for cls, d in (
        (ResponseDeviceDetailsModel, sample),
        (
            ResponseDeviceListModel,
            {
                "traceId": "",
                "code": 0,
                "msg": None,
                "result": {"total": 1, "pageSize": 1, "pageNo": 1, "list": [sample]},
            },
        ),
    ):
        try:
            cls.from_dict(copy.deepcopy(d))
        except Exception:
            pass

    orig_from = vars(ResponseDeviceDetailsModel)["from_dict"].__func__

    def from_dict(cls, d, *a, **k):
        raw = _raw_copy(d) if REC.active else None
        m = orig_from(cls, d, *a, **k)
        if REC.active:
            REC.remember(m, raw)
        return m

    ResponseDeviceDetailsModel.from_dict = classmethod(from_dict)

    orig_list = vars(ResponseDeviceListModel)["from_dict"].__func__

    def list_from_dict(cls, d, *a, **k):
        raws = None
        if REC.active:
            try:
                raws = [_raw_copy(x) for x in d["result"]["list"]]
            except Exception:
                raws = None
        m = orig_list(cls, d, *a, **k)
        if raws is not None:
            for model, raw in zip(m.result.list, raws):
                REC.remember(model, raw)
        return m

    ResponseDeviceListModel.from_dict = classmethod(list_from_dict)

    VeSync.async_call_api = _api_wrapper(vars(VeSync)["async_call_api"], True)

    orig_enter = mock._patch.__enter__

    def enter(self):
        res = orig_enter(self)
        _note_patch(self.target, self.attribute)
        return res

    mock._patch.__enter__ = enter

    orig_dict = mock._patch_dict._patch_dict

    def patch_dict(self):
        res = orig_dict(self)
        if REC.active and isinstance(self.in_dict, str) and self.in_dict.startswith("pyvesync"):
            REC.test_skip = REC.test_skip or f"monkeypatches internals ({self.in_dict})"
        return res

    mock._patch_dict._patch_dict = patch_dict

    try:
        from _pytest.monkeypatch import MonkeyPatch

        orig_set = MonkeyPatch.setattr

        def mp_setattr(self, target, name, value=mock.DEFAULT, raising=True):
            if isinstance(target, str):
                from _pytest.monkeypatch import derive_importpath

                try:
                    attr, annotated = derive_importpath(target, raising)
                except Exception:
                    attr = annotated = None
                res = orig_set(self, target, name, raising=raising)
                if annotated is not None:
                    _note_patch(annotated, attr)
                return res
            res = orig_set(self, target, name, value, raising)
            _note_patch(target, name)
            return res

        MonkeyPatch.setattr = mp_setattr
        orig_item = MonkeyPatch.setitem

        def mp_setitem(self, dic, name, value):
            res = orig_item(self, dic, name, value)
            if REC.active and any(
                v is dic
                for n, m in list(sys.modules.items())
                if n.startswith("pyvesync") and m is not None
                for v in vars(m).values()
            ):
                REC.test_skip = REC.test_skip or f"monkeypatches internals (dict item {name})"
            return res

        MonkeyPatch.setitem = mp_setitem
    except ImportError:
        pass
