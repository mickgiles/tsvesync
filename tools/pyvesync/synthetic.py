"""Synthetic traces and devices.json, one set per device map entry."""

from __future__ import annotations

import copy
import dataclasses
import enum
import functools
import importlib
import inspect
import re
import sys
import traceback

import call_json
from pyvesync import const
from pyvesync.utils.helpers import Timer

import status_variants
import trace_core as core
from driver import CONVERSIONS
from trace_core import REC, camel, dumps, wire

SOURCES = {
    "purifier": "call_json_purifiers",
    "humidifier": "call_json_humidifiers",
    "fan": "call_json_fans",
    "bulb": "call_json_bulbs",
    "outlet": "call_json_outlets",
    "switch": "call_json_switches",
    "thermostat": "call_json_thermostat",
    "fryer": "call_json_fryers",
}
SKIP_METHODS = {"get_details", "update"}
TIMER_METHODS = ("set_timer", "get_timer", "clear_timer")
OUTER_ERROR = -11004000
INNER_ERROR = 11000000
OFFLINE_ERROR = -11300030
RATE_LIMIT_ERROR = -16906000
INVALID = "invalid_value"


def warn(msg):
    print(f"warning: {msg}", file=sys.stderr)


@functools.lru_cache(maxsize=None)
def load_sources():
    """Snapshot upstream response tables. Call before pytest runs: tests grow the defaultdicts."""
    out = {}
    for fam, modname in SOURCES.items():
        try:
            mod = importlib.import_module(modname)
        except ImportError:
            continue
        tables = {}
        for name in (
            "DETAILS_RESPONSES",
            "DETAILS_RESPONSES_COOKING",
            "DETAILS_RESPONSES_STANDBY",
            "DEVICE_DETAILS",
            "METHOD_RESPONSES",
        ):
            t = getattr(mod, name, None)
            if isinstance(t, dict):
                tables[name] = copy.deepcopy(t)
        out[fam] = tables
    return out


def envelope(inner, kind="v2"):
    if kind == "v1":
        return {"traceId": "<traceId>", "code": 0, "msg": None, "result": inner}
    if kind == "legacy":
        return inner
    return {
        "traceId": "<traceId>",
        "code": 0,
        "msg": None,
        "result": {"traceId": "<traceId>", "code": 0, "msg": None, "result": inner},
    }


def kind_of(details, device):
    if isinstance(details, dict):
        if "code" not in details:
            return "legacy"
        r = details.get("result")
        if isinstance(r, dict) and "code" in r and "result" in r:
            return "v2"
        return "v1"
    names = [c.__name__ for c in type(device).__mro__]
    if "BypassV2Mixin" in names:
        return "v2"
    if "BypassV1Mixin" in names or hasattr(device, "call_158_api"):
        return "v1"
    return "v2"


def unwrap(resp):
    if isinstance(resp, tuple) and len(resp) == 2:
        return resp[0]
    return resp


def resolve(resp, kwargs=None):
    if callable(resp):
        params = inspect.signature(resp).parameters
        if kwargs and any(k in params for k in kwargs):
            resp = resp(**{k: v for k, v in kwargs.items() if k in params})
        elif kwargs and params:
            resp = resp(kwargs)
        else:
            resp = resp()
    return unwrap(resp)


# --------------------------------------------------------------------------- argument synthesis


class Call(tuple):
    """(args, kwargs); `bad` marks arguments expected to be rejected."""

    bad = False


def C(*args, **kwargs):
    return Call((tuple(args), kwargs))


def X(*args, **kwargs):
    c = C(*args, **kwargs)
    c.bad = True
    return c


def params_of(fn):
    return list(inspect.signature(fn).parameters.values())[1:]


def ann(p):
    a = p.annotation
    return "" if a is p.empty else (a if isinstance(a, str) else getattr(a, "__name__", str(a)))


def ann_enum(p):
    for tok in re.findall(r"[A-Za-z_]\w*", ann(p)):
        obj = getattr(const, tok, None)
        if isinstance(obj, type) and issubclass(obj, enum.Enum):
            return obj
    return None


def levels(vals):
    vals = list(vals or [])
    if not vals:
        return [X(1)]
    lo, hi = min(vals), max(vals)
    return [C(vals[len(vals) // 2]), C(lo), C(hi), X(hi + 1), X(lo - 1)]


def span(lo, hi, mid=None):
    mid = (lo + hi) // 2 if mid is None else mid
    return [C(mid), C(lo), C(hi), X(hi + 1), X(lo - 1)]


def choices(vals, current=None):
    vals = list(vals or [])
    # Start with a value that differs from the current one.
    vals.sort(key=lambda v: v == current)
    return [C(v) for v in vals] + [X(INVALID)]


def enum_names(cls, current=None):
    return choices([m.name.lower() for m in cls], current)


def toggles(p):
    if "None" in ann(p) or p.default is None:
        return [C(False), C(True), C(None), C(None)]
    return [C(False), C(True)]


def one(vals):
    return [C(v) for v in vals]


def enum_calls(cls, supported):
    return [C(m) if m in supported else X(m) for m in cls] + [X(99)]


def fryer_calls(dev, name):
    Ch = const.AirFryerChamber
    chambers = list(dev.supported_chambers)
    bad_ch = next((c for c in Ch if c not in chambers), 9)
    modes = list(dev.cook_modes)
    cfg = dev.get_cook_mode()
    rec = dev.get_mode_recipe()
    lim = dev.temp_limits()
    t, temp = rec.cook_time, rec.target_temp
    U = const.TemperatureUnits
    other_unit = U.CELSIUS if dev.temp_unit == U.FAHRENHEIT else U.FAHRENHEIT
    other = cfg.to_recipe(other_unit)
    rep = dataclasses.replace
    second = dev.get_mode_recipe(modes[1] if len(modes) > 1 else modes[0])

    if name in ("end", "stop", "resume", "cook_from_preheat"):
        return [C(c) for c in chambers] + [X(bad_ch)]
    if name == "set_mode":
        calls = [C(t, temp, ready_start=False), C(t, temp)]
        for m in modes:
            r = dev.get_mode_recipe(m)
            calls.append(C(r.cook_time, r.target_temp, cook_mode=m))
        calls += [
            C(t, lim.min_temp),
            C(t, lim.max_temp),
            C(t, lim.min_temp + 1),
            X(t, lim.max_temp + 50),
            X(t, lim.min_temp - 50),
            X(0, temp),
            X(-60, temp),
        ]
        if cfg.time_limits:
            tl = cfg.time_limits
            calls += [
                C(tl.min_seconds, temp),
                C(tl.max_seconds, temp),
                X(tl.max_seconds + tl.step_seconds, temp),
                X(tl.min_seconds + 1, temp),
            ]
        calls += [
            X(t, temp, cook_mode=INVALID),
            C(t, other.target_temp, temp_unit=other_unit.value),
            X(t, temp, temp_unit="kelvin"),
        ]
        if "preheat" in dev.features:
            calls += [C(t, temp, preheat_time=300, ready_start=False), X(t, temp, preheat_time=-60)]
        else:
            calls.append(C(t, temp, preheat_time=300))
        calls += [C(t, temp, chamber=c, ready_start=False) for c in chambers[1:]]
        calls.append(X(t, temp, chamber=bad_ch))
        return calls
    if name == "set_mode_from_recipe":
        calls = [C(rec, ready_start=False), C(second), C(other)]
        if "preheat" in dev.features:
            calls.append(C(rep(rec, preheat_time=300)))
        calls += [
            X(rep(rec, cook_mode=INVALID)),
            X(rep(rec, target_temp=lim.max_temp + 100)),
            X(rep(rec, cook_time=0)),
            X(rep(rec, temp_unit="kelvin")),
        ]
        calls += [C(rec, chamber=c) for c in chambers[1:]]
        calls.append(X(rec, chamber=bad_ch))
        return calls
    if name == "set_chamber_modes":
        S = const.AirFryerSyncType
        longer = rep(second, cook_time=max(second.cook_time, t) + 300)
        return [
            C(rec, longer, ready_start=False),
            C(rec, second),
            C(rec, second, sync_type=S.OFF),
            C(rec, sync_type=S.MATCH),
            X(rec),
            X(rec, second, sync_type=S.MATCH),
            X(rec, rep(second, cook_mode=INVALID)),
        ]
    return None


def specific_calls(fam, dev, name, ps):
    pnames = [p.name for p in ps]
    st = dev.state
    if fam == "fryer":
        r = fryer_calls(dev, name)
        if r is not None:
            return r
    if fam == "thermostat":
        if name == "set_mode":
            return enum_calls(const.ThermostatWorkModes, dev.supported_work_modes)
        if name == "set_fan_mode":
            return enum_calls(const.ThermostatFanModes, dev.fan_modes)
        if name == "set_eco_type":
            return enum_calls(const.ThermostatEcoTypes, dev.eco_types)
        if name in ("set_temp_point", "set_cool_to_temp", "set_heat_to_temp"):
            return one([72, 68.5, 45, 95])
        if name == "toggle_lock":
            return [C(True, 1234), C(False), C(True, "0042"), X(True), X(True, 10000), X(True, -1)]
        if name == "turn_on_lock":
            return [C(1234), C("0042"), X(10000)]

    table = {
        "set_timer": lambda: [C(600), C(1200, "off"), C(900, "on"), X(600, INVALID)],
        "set_mode": lambda: choices(getattr(dev, "modes", None) or getattr(dev, "mist_modes", None), st.mode),
        "set_fan_speed": lambda: levels(dev.fan_levels) + [C()],
        "set_mist_level": lambda: levels(dev.mist_levels),
        "set_warm_level": lambda: levels(dev.warm_mist_levels),
        "set_humidity": lambda: span(*dev.target_minmax),
        "set_color_hue": lambda: span(0, 360, 120),
        "set_nightlight_mode": lambda: choices(dev.nightlight_modes, getattr(st, "nightlight_status", None)),
        "set_nightlight_state": lambda: choices(dev.nightlight_modes, getattr(st, "nightlight_status", None)),
        "set_auto_mode_type": lambda: choices(dev.auto_mode_types, st.auto_mode_type),
        "set_aqi_light_mode": lambda: enum_names(const.PurifierAqiLightMode, st.aqi_light_mode),
        "set_health_protect_profile": lambda: enum_names(const.PurifierHealthProtectProfile, st.health_protect_profile),
        "set_quiet_period_mode": lambda: enum_names(const.PurifierQuietPeriodMode, st.quiet_period_mode),
        "set_quiet_period_times": lambda: [C(75600, 25200), C(0, 86399), X(-1, 21600), X(79200, 86400)],
        "set_hsv": lambda: [
            C(120, 50, 80),
            C(0, 0, 0),
            C(360, 100, 100),
            X(361, 50, 50),
            X(120, 101, 50),
            X(120, 50, -1),
        ],
        "set_color_mode": lambda: choices(getattr(st, "color_modes", None) or ["white", "hsv"]),
        "set_backlight_status": lambda: [C(True, 255, 0, 0), C(False), C(True), X(True, 300, 0, 0)],
        "set_rgb_nightlight": lambda: [
            C(True, 60, 255, 0, 0),
            C(brightness=50),
            C(red=0, green=128, blue=255),
            C(color_mode="marquee"),
            C(color_mode="color"),
            C(power=False),
            C(),
            X(brightness=101),
            X(red=256, green=0, blue=0),
            X(color_mode=INVALID),
        ],
        "set_vertical_oscillation_range": lambda: [C(top=60, bottom=10), C(), C(top=120, bottom=0)],
        "set_horizontal_oscillation_range": lambda: [C(left=30, right=120), C(), C(left=0, right=150)],
    }
    if name in table:
        return table[name]()
    if name in (
        "set_brightness",
        "set_nightlight_brightness",
        "set_color_temp",
        "set_color_saturation",
        "set_color_value",
    ):
        return span(0, 100, 40)
    if name == "set_auto_preference":
        prefs = list(dev.auto_preferences) or ["default"]
        return one(prefs) + [C(prefs[0], 300), X(INVALID)]
    if name in ("set_rgb", "set_backlight_color"):
        return [C(255, 0, 0), C(10, 120, 240), C(0, 0, 0), C(255, 255, 255), X(256, 0, 0), X(0, -1, 0)]
    if name == "set_status":
        if "color_hue" in pnames:
            return [
                C(brightness=40),
                C(color_temp=30),
                C(color_hue=200, color_saturation=60, color_value=70),
                C(color_mode="white"),
                C(color_mode="hsv"),
                X(),
                X(brightness=150),
            ]
        if "red" in pnames:
            return [C(40), C(red=0, green=255, blue=0), C(50, 0, 0, 255), X(), X(150), X(red=300, green=0, blue=0)]
        if "color_temp" in pnames:
            return [C(40, 30), C(color_temp=60), C(), X(150), X(50, 150)]
    return None


def generic_calls(dev, name, ps):
    """Fallback for methods this generator does not know."""
    if not ps:
        return [C()]
    if len(ps) == 1 and "bool" in ann(ps[0]) and ps[0].kind is not ps[0].KEYWORD_ONLY:
        return toggles(ps[0])

    def sample(p):
        a = ann(p)
        e = ann_enum(p)
        if e is not None:
            return list(e), [99 if issubclass(e, int) else INVALID]
        if "bool" in a:
            return [True, False], []
        if "int" in a or "float" in a:
            return [1, 0, 100], [-1]
        if "str" in a:
            return ["on", "off"], [INVALID]
        if p.default is not p.empty:
            return [p.default], []
        return None, []

    samples = [sample(p) for p in ps]
    if any(s[0] is None for s in samples):
        warn(f"no synthetic arguments for {type(dev).__name__}.{name}")
        return []

    def make(vals, ctor=C):
        args, kw = [], {}
        for p, v in zip(ps, vals):
            if p.kind is p.KEYWORD_ONLY:
                kw[p.name] = v
            else:
                args.append(v)
        return ctor(*args, **kw)

    base = [s[0][0] for s in samples]
    calls = [make(base)]
    for i, (vals, bad) in enumerate(samples):
        for v in vals[1:]:
            calls.append(make(base[:i] + [v] + base[i + 1 :]))
        for v in bad:
            calls.append(make(base[:i] + [v] + base[i + 1 :], X))
    return calls


def calls_for(fam, dev, name, fn):
    ps = params_of(fn)
    try:
        calls = specific_calls(fam, dev, name, ps)
    except Exception as e:
        warn(f"{type(dev).__name__}.{name}: {type(e).__name__}: {e}")
        calls = None
    sig = inspect.signature(fn)

    def clean(calls):
        out, seen = [], set()
        for call in calls:
            args, kw = call
            try:
                pos, k = core.bind_args(sig, args, kw)
            except core.Unserializable:
                continue
            key = dumps([pos, k])
            if key in seen and (pos or k):  # repeating a bare toggle is intentional
                continue
            seen.add(key)
            out.append(call)
        return out

    out = clean(calls) if calls else []
    return out or clean(generic_calls(dev, name, ps))


def commands(cls):
    out = {}
    for name, fn in core.class_members(cls).items():
        if name.startswith("_") or name in SKIP_METHODS or re.match(r"call_.*api$", name):
            continue
        if inspect.isfunction(fn) and inspect.iscoroutinefunction(fn) and not core.is_deprecated(fn):
            out[name] = fn
    return out


def noop(step):
    return (
        not step["calls"]
        and not step["state"]
        and not step.get("stateChamber2")
        and "error" not in step
        and "seed" not in step
    )


def refused(step):
    return noop(step) and step["result"] in (False, None)


def worked(step):
    return bool(step["calls"]) and "error" not in step and step["result"] is not False


# --------------------------------------------------------------------------- canned responses

# Upstream has no getTsMinorInfo fixture; this one follows the ThermostatMinorDetails model.
THERMOSTAT_CONFIG = {
    "mcuVersion": "1.0.0",
    "hvacCapcity": 3,
    "timeStamp": core.FIXED_NOW,
    "timeZone": -5,
    "offsetInSec": -18000,
    "timeFmt": 0,
    "dateFmt": 0,
    "fanDelayTime": 60,
    "fanCirTime": 900,
    "hvacProtecTime": 300,
    "hvacMinOnTime": 180,
    "auxMinOnTime": 180,
    "screenBrightness": 80,
    "standbyTimeOut": 30,
    "auxLowBalanceTemp": 20,
    "auxHighBalanceTemp": 40,
    "keyTone": True,
    "smartScheduleEnabled": False,
    "timeToTempEnabled": True,
    "earlyOnEnabled": False,
    "reminderList": [{"code": 150, "enabled": True, "frequency": 90, "lastMaintenTime": 1700000000}],
    "alarmList": [{"code": 100, "enabled": True}, {"code": 104, "enabled": False, "auxRunTimeLimit": 3600}],
}


def source_of(fn):
    try:
        return inspect.getsource(inspect.unwrap(fn))
    except (OSError, TypeError):
        return ""


def timer_response(name, fn, kind):
    """Most upstream tables have no timer responses; build one matching the model the method parses."""
    src = source_of(fn)
    if name == "set_timer":
        return envelope({"id": 1}) if kind == "v2" else envelope({"timerID": "1"}, kind)
    if kind == "legacy":
        return None  # the real body is a bare list, which async_call_api never returns
    if kind == "v1":
        key = "counterTime" if "TimeItemV1" in src else "counterTimer"
        item = {"timerID": "1", key: "600", "action": "off", "status": "on", "resetTime": "500"}
        if key == "counterTime":
            item["uuid"] = "uuid"
        return envelope({"timers": [item]}, "v1")
    if "ResultV2GetTimerV2" in src:
        return envelope(
            {
                "timers": [
                    {"id": 1, "remain": 500, "total": 600, "startAct": [{"type": "powerSwitch", "act": 0, "num": 0}]}
                ]
            }
        )
    return envelope({"timers": [{"id": 1, "remain": 500, "total": 600, "action": "off"}]})


@functools.lru_cache(maxsize=None)
def preheat_end_fixtures():
    try:
        cap = importlib.import_module("test_fryer_captures")
    except Exception:
        return {}
    out = {}
    for key, build in (
        ("CS158-AF", lambda: cap._158_return_status(cap.CS158_PREHEAT_END)),
        ("CS358-AF", lambda: cap._cs358_status("preheatEnd", preheat=(240, 0, 350))),
    ):
        try:
            out[key] = wire(build())
        except Exception:
            pass
    return out


def inner_of(body):
    r = body.get("result") if isinstance(body, dict) else None
    if isinstance(r, dict) and isinstance(r.get("result"), dict):
        return r["result"]
    return r if isinstance(r, dict) else body


# --------------------------------------------------------------------------- per-entry generation


class Entry:
    def __init__(self, drv, fam, entry, tables):
        self.drv, self.fam, self.entry, self.tables = drv, fam, entry, tables
        self.key = entry.setup_entry
        self.raw = wire(call_json.DeviceList.device_list_item(entry), do_scrub=False)
        self.traces = []
        self.valid = {}
        tr = drv.build(self.raw)
        if tr is None:
            raise RuntimeError(f"cannot build {self.key}")
        self.cls = type(tr.device)
        self.cmds = commands(self.cls)

        table = self._table("DETAILS_RESPONSES", "DETAILS_RESPONSES_COOKING", "DEVICE_DETAILS")
        self.methods = self._table("METHOD_RESPONSES").get(self.key)
        self.details = self._fixture(table)
        self.standby = self._fixture(self._table("DETAILS_RESPONSES_STANDBY"))
        self.kind = kind_of(self.details, tr.device)

        factory = getattr(self.methods, "default_factory", None)
        if factory is not None:
            self.success = wire(resolve(factory()))
        else:
            self.success = None if self.kind == "legacy" else envelope({}, self.kind)
        # A callable response (e.g. a bulb echoing its status) also serves sibling setters.
        self.shared = next((r for r in (self.methods or {}).values() if callable(r)), None)

    def _table(self, *names):
        for n in names:
            if n in self.tables:
                return self.tables[n]
        return {}

    def _fixture(self, table):
        if not table:
            return None
        d = table.get(self.key)
        if d is None:
            d = self._borrow(table)
        return None if d is None else self._normalize(resolve(d))

    def _outcome(self, body):
        tr = self.drv.build(self.raw)
        saved, self.drv.raises = self.drv.raises, False
        try:
            step = self.drv.call(tr, "get_details", resp=body)
        finally:
            self.drv.raises = saved
        return dumps([step.get("error"), step["state"], step.get("stateChamber2")])

    def _normalize(self, body):
        plain = wire(body)
        leaves = list(core.coercible_leaves(body))
        if not leaves:
            return plain
        want = self._outcome(body)
        if self._outcome(plain) == want:
            return plain
        for conv in CONVERSIONS:
            cand = core.with_leaves(plain, leaves, conv)
            if self._outcome(cand) == want:
                return cand
        warn(f"{self.key}: details fixture behaves differently as plain JSON")
        return plain

    def _borrow(self, table):
        """Fixture from the closest relative in the same family."""
        sibs = [(e, table[e.setup_entry]) for f, e in core.map_entries() if f == self.fam and e.setup_entry in table]
        for c in self.cls.__mro__:
            if not c.__module__.startswith("pyvesync.devices"):
                break
            for e, d in sibs:
                other = getattr(e.module, e.class_name, None)
                if other is not None and c in other.__mro__:
                    d = copy.deepcopy(resolve(d))
                    self._adapt(d, e)
                    return d
        return None

    def _adapt(self, d, other):
        mine, theirs = getattr(self.entry, "temp_unit", None), getattr(other, "temp_unit", None)
        if mine is None or mine == theirs:
            return
        unit = str(getattr(mine, "value", mine))

        def walk(o):
            if isinstance(o, dict):
                for k, v in o.items():
                    if k == "tempUnit":
                        o[k] = unit
                    elif "temp" in k.lower() and isinstance(v, (int, float)) and not isinstance(v, bool) and v:
                        o[k] = round((v - 32) * 5 / 9) if unit == "c" else round(v * 9 / 5 + 32)
                    else:
                        walk(v)
            elif isinstance(o, list):
                for x in o:
                    walk(x)

        walk(d)

    # ---- responses
    def response(self, name, args=(), kw=None):
        named = dict(kw or {})
        fn = self.cmds.get(name)
        if fn is not None:
            for p, v in zip(params_of(fn), args):
                named[p.name] = v
        if self.methods is not None and name in self.methods:
            return wire(resolve(self.methods[name], named))
        if name in ("set_timer", "get_timer") and fn is not None:
            return timer_response(name, fn, self.kind)
        if self.fam == "thermostat" and name == "get_configuration":
            return envelope(THERMOSTAT_CONFIG)
        if self.shared and name.startswith("set_"):
            return wire(resolve(self.shared, {k.replace("color_", ""): v for k, v in named.items()}))
        return self.success

    def _echo(self, body, resp):
        """Mirror the fields a status-setting request carries into its response."""
        data = ((body or {}).get("payload") or {}).get("data")
        inner = inner_of(resp)
        if isinstance(data, dict) and isinstance(inner, dict):
            resp = copy.deepcopy(resp)
            inner = inner_of(resp)
            for k, v in data.items():
                if k in inner and v not in ("", None):
                    inner[k] = v
        return resp

    # ---- trace helpers
    def start(self, details=True):
        tr = self.drv.build(self.raw)
        d = self.details if details is True else details
        if d:
            self.drv.call(tr, "get_details", resp=d)
        return tr

    def run(self, tr, name, call=((), {})):
        args, kw = copy.deepcopy(tuple(call))
        if name == "update_energy":
            q = [(self.response(m), 200) for m in ("get_weekly_energy", "get_monthly_energy", "get_yearly_energy")]
            return self.drv.call(tr, name, args, kw, resp=self.success, queue=q)
        resp = self.response(name, args, kw)
        if self.shared and name.startswith("set_"):
            resp = functools.partial(self._echo_resp, resp)
        return self.drv.call(tr, name, args, kw, resp=resp)

    def _echo_resp(self, resp, body):
        return self._echo(body, resp)

    def finish(self, tr, label):
        if tr.steps:
            self.traces.append((self.fam, REC.export(tr, f"synthetic::{self.key}::{label}", self.drv.info), tr.meta))

    def note(self, name, call, step):
        if name not in self.valid and not getattr(call, "bad", False) and worked(step):
            self.valid[name] = call

    # ---- generation
    def generate(self):
        if self.details is not None:
            tr = self.start()
            if self.standby is not None:
                self.drv.call(tr, "get_details", resp=self.standby)
            self.finish(tr, "getDetails")

        probe = self.start()
        plans = {n: calls_for(self.fam, probe.device, n, fn) for n, fn in self.cmds.items()}
        shortcuts, unsupported = [], []

        for name, calls in plans.items():
            if not calls or name in TIMER_METHODS:
                continue
            if self.fam == "fryer" and name in ("end", "stop", "resume", "cook_from_preheat", "quit_sync"):
                self._fryer_control(name, calls, unsupported)
                continue
            tr = self.start()
            base = len(tr.steps)
            for call in calls:
                step = self.run(tr, name, call)
                self.note(name, call, step)
            body = tr.steps[base:]
            if all(refused(s) for s in body):
                unsupported.append((name, calls[0]))
            elif len(calls) == 1:
                shortcuts.append((name, calls[0]))
            else:
                if name not in self.valid and body[0]["result"] is True:
                    self.valid[name] = calls[0]
                self.finish(tr, camel(name))

        self._timers(plans, unsupported)

        if shortcuts:
            tr = self.start()
            for name, call in shortcuts:
                self.run(tr, name, call)
            self.finish(tr, "shortcuts")
        if unsupported:
            tr = self.start()
            for name, call in unsupported:
                self.run(tr, name, call)
            self.finish(tr, "unsupported")
        self._errors()
        self._while_off()
        try:
            status_variants.generate(self, envelope, THERMOSTAT_CONFIG, warn)
        except Exception:
            core.Clock.now = float(core.FIXED_NOW)
            warn(f"{self.key}: status variants failed\n{traceback.format_exc()}")
        return self.traces

    def _timers(self, plans, unsupported):
        if not all(m in plans for m in TIMER_METHODS):
            return
        tr = self.start()
        base = len(tr.steps)
        for call in plans["set_timer"]:
            step = self.run(tr, "set_timer", call)
            self.note("set_timer", call, step)
            if "error" in step:
                break
        if tr.device.state.timer is None and any(s["calls"] for s in tr.steps[base:]):
            tr.device.state.timer = Timer(600, "off", id=1)
        self.run(tr, "clear_timer")
        self.run(tr, "get_timer")
        self.run(tr, "clear_timer")
        if all(refused(s) for s in tr.steps[base:]):
            unsupported += [("set_timer", plans["set_timer"][0]), ("get_timer", C()), ("clear_timer", C())]
        else:
            self.finish(tr, "timer")

    def _fryer_control(self, name, calls, unsupported):
        tr = self.start()
        base = len(tr.steps)
        dev = tr.device
        rec = dev.get_mode_recipe()
        for call in calls:
            ch = call[0][0] if call[0] else 1
            if call.bad:
                self.run(tr, name, call)
            elif name == "cook_from_preheat":
                self.run(tr, name, call)
                if "preheat" in dev.features:
                    fixture = preheat_end_fixtures().get(self.key)
                    if fixture:
                        self.drv.call(tr, "get_details", resp=fixture)
                    else:
                        dev.state.set_state(
                            cook_status=const.AirFryerCookStatus.PREHEAT_END,
                            cook_time=dev.convert_time_for_api(rec.cook_time),
                            cook_temp=rec.target_temp,
                            cook_mode=rec.cook_mode,
                            preheat_set_time=dev.convert_time_for_api(300),
                            preheat_last_time=0,
                        )
                        dev.state.last_timestamp = None
                    self.run(tr, name, call)
            elif name == "quit_sync":
                self.note(name, call, self.run(tr, name, call))
                longer = dataclasses.replace(rec, cook_time=rec.cook_time + 300)
                if "set_chamber_modes" in self.cmds:
                    self.run(tr, "set_chamber_modes", C(rec, longer, ready_start=False))
                    self.run(tr, name, call)
            else:
                if name == "resume":
                    self.run(tr, "stop", call)
                self.note(name, call, self.run(tr, name, call))
                self.run(tr, "set_mode", C(rec.cook_time, rec.target_temp, chamber=ch, ready_start=False))
                if name == "resume":
                    self.run(tr, "stop", call)
                self.note(name, call, self.run(tr, name, call))
        mine = [s for s in tr.steps[base:] if s["method"] == camel(name)]
        if all(not s["calls"] and s["result"] is False for s in mine):
            unsupported.append((name, calls[0]))
        else:
            self.finish(tr, camel(name))

    def _error_bodies(self):
        if self.kind == "legacy":
            return [
                {"error": OUTER_ERROR},
                {"error": INNER_ERROR},
                {"error": OFFLINE_ERROR},
                None,
                {"error": RATE_LIMIT_ERROR},
            ]
        env = {"traceId": "<traceId>", "code": 0, "msg": None}
        return [
            {**env, "code": OUTER_ERROR, "msg": "error", "result": None},
            {**env, "result": {"traceId": "<traceId>", "code": INNER_ERROR, "msg": "error", "result": {}}},
            {**env, "code": OFFLINE_ERROR, "msg": "device offline", "result": None},
            dict(env),
            {**env, "code": RATE_LIMIT_ERROR, "msg": "request too frequent", "result": None},
        ]

    def _errors(self):
        cmd = next(
            (n for n in ("turn_off", "turn_on", "toggle_switch", "set_mode", "end", *self.valid) if n in self.valid),
            None,
        )
        tr = self.start()
        healthy = dumps([tr.state, tr.state2])
        for body in self._error_bodies():
            self.drv.call(tr, "get_details", resp=body)
            if cmd:
                args, kw = self.valid[cmd]
                self.drv.call(tr, cmd, args, kw, resp=body)
            if self.details is not None and dumps([tr.state, tr.state2]) != healthy:
                self.drv.call(tr, "get_details", resp=self.details)
        self.finish(tr, "errors")

    def _while_off(self):
        cmds = [
            (n, c)
            for n, c in self.valid.items()
            if n not in ("turn_on", "turn_off", "toggle_switch") and not n.endswith("_energy")
        ]
        # Skip turn_on_x / turn_off_x when toggle_x is covered.
        cmds = [
            (n, c)
            for n, c in cmds
            if re.sub(r"^turn_(on|off)_", "toggle_", n) not in self.valid or n.startswith("toggle_")
        ]
        if self.fam == "fryer":
            tr = self.start(self.standby or self.details)

            def idle():
                states = [s for s in (tr.device.state, tr.extra) if s is not None]
                return all(s.cook_status == const.AirFryerCookStatus.STANDBY for s in states)

            def off():
                if idle():
                    return
                if self.standby is not None:
                    self.drv.call(tr, "get_details", resp=self.standby)
                if not idle():
                    for s in (tr.device.state, tr.extra):
                        if s is not None:
                            s.set_standby()
        elif self.fam == "thermostat":
            d = copy.deepcopy(self.details)
            inner = inner_of(d) if d else None
            if isinstance(inner, dict) and "workMode" in inner:
                inner.update({"workMode": 0, "workStatus": 0, "fanStatus": 0})
            tr = self.start(d or False)

            def off():
                pass
        else:
            tr = self.start()
            dev = tr.device

            def off():
                if dev.is_on and "turn_off" in self.cmds:
                    self.run(tr, "turn_off")
                if dev.is_on:
                    dev.state.device_status = const.DeviceStatus.OFF

        off()
        for name, call in cmds:
            off()
            self.run(tr, name, call)
        self.finish(tr, "whileOff")


def generate(drv, traces=True):
    drv.configure(drv.info, True)
    sources = load_sources()
    devices, out = {}, []
    for fam, entry in core.map_entries():
        e = Entry(drv, fam, entry, sources.get(fam, {}))
        devices[entry.setup_entry] = {
            "family": fam,
            "className": entry.class_name,
            "device": e.raw,
            "details": e.details,
            "success": e.success,
        }
        if traces:
            try:
                out.extend(e.generate())
            except Exception:
                warn(f"{entry.setup_entry}: synthetic generation failed\n{traceback.format_exc()}")
    return devices, out
