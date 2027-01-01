#!/usr/bin/env python3
"""Record golden traces of pyvesync's client: login, cross-region, 2FA, trust, discovery, firmware, re-login.

Usage: python gen_core_golden.py <pyvesync checkout> <tsvesync root>
Writes test/fixtures/shared/core.json, replayed against tsvesync by test/shared/core-golden.test.ts.

Each trace drives one VeSync instance through a scripted HTTP session, so requests pass through the
real async_call_api. A step records the requests sent, the responses served, the outcome and the
client state that changed.
"""
import os
import sys

if os.environ.get("PYTHONHASHSEED") != "0" or os.environ.get("TZ") != "UTC":
    os.execve(sys.executable, [sys.executable, *sys.argv], dict(os.environ, PYTHONHASHSEED="0", TZ="UTC"))
sys.dont_write_bytecode = True

import asyncio  # noqa: E402
import copy  # noqa: E402
import dataclasses  # noqa: E402
import enum  # noqa: E402
import inspect  # noqa: E402
import json  # noqa: E402
import logging  # noqa: E402
import re  # noqa: E402
import subprocess  # noqa: E402
import tempfile  # noqa: E402
import time  # noqa: E402
import tomllib  # noqa: E402
import types  # noqa: E402
from collections.abc import Mapping  # noqa: E402
from pathlib import Path  # noqa: E402
from urllib.parse import urlsplit  # noqa: E402

checkout = Path(sys.argv[1]).resolve()
root = Path(sys.argv[2]).resolve()
sys.path[:0] = [str(checkout / "src"), str(checkout / "src" / "tests"), str(Path(__file__).resolve().parent)]
logging.disable(logging.CRITICAL)

import orjson  # noqa: E402
from aiohttp import ClientConnectionError  # noqa: E402

import call_json  # noqa: E402
from pyvesync import VeSync, const, device_map  # noqa: E402
from pyvesync.utils import errors  # noqa: E402
from pyvesync.utils.helpers import Helpers  # noqa: E402

from families import LOOKUP_ORDER, check_families  # noqa: E402

check_families(device_map)

NOW = 1798804800  # 2027-01-01T12:00:00Z
CLIENT = {
    "username": "user@example.com",
    "password": "pässwörd-1",
    # pyvesync derives these from the machine; the replay configures its client with the fixed values.
    "terminalId": "2" + "0123456789abcdef" * 2,
    "clientName": const.PHONE_BRAND,
}
MACHINE_IDS = {const.TERMINAL_ID: CLIENT["terminalId"], getattr(const, "MOBILE_ID", ""): "1000000000000000"}
MACHINE_IDS.pop("", None)


def warn(msg):
    print(f"warning: {msg}", file=sys.stderr)


# --------------------------------------------------------------------------- clock


class Clock:
    now = float(NOW)


def _now():
    return Clock.now


class _FrozenTime(types.ModuleType):
    def __init__(self):
        super().__init__("time")
        self.time = self.monotonic = _now

    def __getattr__(self, name):
        return getattr(time, name)


def freeze_clocks():
    frozen = _FrozenTime()
    for name, module in list(sys.modules.items()):
        if not name.startswith("pyvesync") or module is None:
            continue
        for attr, val in list(vars(module).items()):
            if val is time:
                setattr(module, attr, frozen)
            elif val is time.time or val is time.monotonic:
                setattr(module, attr, _now)


freeze_clocks()

# --------------------------------------------------------------------------- serialization


def camel(name):
    head, *rest = name.split("_")
    return head + "".join(p[:1].upper() + p[1:] for p in rest)


def plain(v):
    if isinstance(v, enum.Enum):
        return plain(v.value)
    if dataclasses.is_dataclass(v) and not isinstance(v, type):
        return {camel(f.name): plain(getattr(v, f.name)) for f in dataclasses.fields(v)}
    if isinstance(v, Mapping):
        return {str(plain(k)): plain(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [plain(x) for x in v]
    if isinstance(v, (set, frozenset)):
        return sorted(plain(x) for x in v)
    if v is None or isinstance(v, (str, int, float, bool)):
        return v
    raise TypeError(f"cannot serialize {v!r}")


def wire(v):
    return None if v is None else orjson.loads(orjson.dumps(v, option=orjson.OPT_NON_STR_KEYS))


def dumps(v):
    return json.dumps(v, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def trace_shape(v):
    """Keep the shape of a traceId and drop its per-run parts. Mirrored in core-golden.test.ts."""
    if not isinstance(v, str):
        return v
    s = re.sub(r"(?<=[A-Za-z])" + re.escape(const.TERMINAL_ID[-5:-1]) + r"(?=\d{10})", "{terminal}", v, count=1)
    s = re.sub(r"\d{10,}", "{time}", s)
    s = re.sub(r"\d+", lambda m: "{" + "#" * len(m.group()) + "}", s)
    return f"<traceId {s}>"


def normalize(v, key=None):
    if isinstance(v, dict):
        return {k: normalize(x, k) for k, x in v.items()}
    if isinstance(v, list):
        items = [normalize(x) for x in v]
        # pyvesync keeps devices in a set, so the order of these lists is arbitrary.
        return sorted(items) if key == "cidList" else items
    if key == "traceId":
        return trace_shape(v)
    if isinstance(v, str):
        return MACHINE_IDS.get(v, v)
    return v


# --------------------------------------------------------------------------- transport


class Reply:
    def __init__(self, body=None, status=200, network=None):
        self.body, self.status, self.network = body, status, network

    def record(self):
        if self.network is not None:
            return {"networkError": self.network}
        out = {"response": wire(self.body)}
        if self.status != 200:
            out["status"] = self.status
        return out


def reply(r):
    return r if isinstance(r, Reply) else Reply(r)


def http(status):
    return Reply(None, status)


OFFLINE = Reply(network="Cannot connect to host")
# Served when a step makes more requests than scripted.
UNSCRIPTED = Reply({"traceId": "TRACE_ID", "code": -5, "msg": "unscripted request", "result": None})


class Response:
    def __init__(self, method, url, r):
        self.method, self.url, self.status, self.headers = method, urlsplit(url), r.status, {}
        self._data = b"" if r.body is None else orjson.dumps(r.body)

    async def read(self):
        return self._data

    async def __aenter__(self):
        # Let concurrent requests start before the first answer arrives.
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        return self

    async def __aexit__(self, *exc):
        return False


class Session:
    def __init__(self):
        self.load([], None)

    def load(self, replies, rest):
        self.queue = [reply(r) for r in replies]
        self.rest = None if rest is None else reply(rest)
        self.calls = []
        self.unscripted = 0

    def request(self, method, url, json=None, headers=None, **_):
        if self.queue:
            r = self.queue.pop(0)
        elif self.rest is not None:
            r = self.rest
        else:
            r = UNSCRIPTED
            self.unscripted += 1
        if len(self.calls) > 60:
            raise RuntimeError("runaway request loop")
        # Defaults left out: method "post", no headers, no body, status 200.
        call = {"url": str(url)}
        if str(method).lower() != "post":
            call["method"] = str(method).lower()
        if headers:
            call["headers"] = normalize(wire(dict(headers)))
        if json is not None:
            call["body"] = normalize(wire(json))
        self.calls.append({**call, **r.record()})
        if r.network is not None:
            raise ClientConnectionError(r.network)
        return Response(method, url, r)

    async def close(self):
        pass


# --------------------------------------------------------------------------- client


def need(obj, name):
    if not hasattr(obj, name):
        sys.exit(f"ERROR: pyvesync.{type(obj).__name__} has no `{name}`; update tools/pyvesync/gen_core_golden.py")
    return getattr(obj, name)


def maybe(obj, name):
    try:
        return getattr(obj, name)
    except AttributeError:
        return None


def challenge(c):
    if c is None:
        return None
    return {"bizToken": c.biz_token, "methods": plain(c.methods), "email": c.email, "accountId": c.account_id}


def failure(e):
    out = {"name": type(e).__name__}
    if not isinstance(e, errors.VeSyncError):
        return out  # Python-internal failures have no counterpart text in tsvesync.
    out["message"] = str(e)
    for attr in ("reason", "code", "methods", "biz_token", "email"):
        if hasattr(e, attr):
            out[camel(attr)] = plain(getattr(e, attr))
    return out


DEVICE_FIELDS = ("cid", "sub_device_no", "device_name", "device_type", "product_type", "config_module", "uuid",
                 "mac_id", "device_region", "connection_type", "type", "device_image", "current_firm_version",
                 "latest_firm_version", "firmware_update")
GROUPS = [n for n, v in vars(type(VeSync("", "").devices)).items() if isinstance(v, property) and not n.startswith("_")]


class Client:
    def __init__(self, options, stored, tmp):
        self.session = Session()
        o = {**CLIENT, **options}
        kw = {}
        if "countryCode" in o:
            kw["country_code"] = o["countryCode"]
        if "timeZone" in o:
            kw["time_zone"] = o["timeZone"]
        self.m = VeSync(o["username"], o["password"], session=self.session, **kw)
        self.auth = need(self.m, "auth")
        self.instances = []
        self.file = None
        if stored is not None:
            self.file = Path(tmp) / "session.json"
            self.file.write_text(json.dumps(stored))

    def instance(self, d):
        for i, x in enumerate(self.instances):
            if x is d:
                return i
        self.instances.append(d)
        return len(self.instances) - 1

    def device(self, d):
        out = {"instance": self.instance(d), "className": type(d).__name__}
        out.update({camel(f): plain(getattr(d, f)) for f in DEVICE_FIELDS})
        out["deviceStatus"] = plain(d.state.device_status)
        out["connectionStatus"] = plain(d.state.connection_status)
        return out

    def state(self):
        m, a = self.m, self.auth
        key = lambda d: (d.cid, d.sub_device_no or 0)  # noqa: E731
        devs = sorted(m.devices, key=key)
        groups = {camel(g): [d.cid for d in sorted(getattr(m.devices, g), key=key)] for g in GROUPS}
        out = {
            "enabled": m.enabled,
            "isAuthenticated": a.is_authenticated,
            "token": maybe(m, "token"),
            "accountId": maybe(m, "account_id"),
            "countryCode": m.country_code,
            "currentRegion": m.current_region,
            "timeZone": m.time_zone,
            "pendingTwoFactor": challenge(need(a, "pending_2fa")),
            "newBackupCode": need(a, "new_backup_code"),
            "authStopReason": plain(need(m, "_reauth_stop_reason")),
            "devices": [self.device(d) for d in devs],
            "groups": {g: cids for g, cids in groups.items() if cids},
        }
        if self.file is not None:
            saved = json.loads(self.file.read_text()) if self.file.exists() else None
            out["stored"] = saved and {"token": saved["token"], "accountId": saved["account_id"],
                                       "countryCode": saved["country_code"], "region": saved["current_region"]}
        return out

    async def call(self, method, args):
        m, a = self.m, self.auth
        args = copy.deepcopy(args)
        simple = {
            "login": (m, "login"), "reauthenticate": (a, "reauthenticate"),
            "sendTwoFactorEmailCode": (m, "send_2fa_email_code"), "completeTwoFactorLogin": (m, "complete_2fa_login"),
            "getDevices": (m, "get_devices"), "update": (m, "update"), "updateAllDevices": (m, "update_all_devices"),
            "checkFirmware": (m, "check_firmware"), "clearCredentials": (a, "clear_credentials"),
        }
        if method in simple:
            r = need(*simple[method])(*args)
            return plain(await r) if inspect.isawaitable(r) else plain(r)
        if method == "setDeviceTrust":
            kw = {"device_id": args[1]} if len(args) > 1 else {}
            return plain(await need(m, "set_device_trust")(*args[:1], **kw))
        if method == "setCredentials":
            s = args[0]
            return m.set_credentials(s["token"], s["accountId"], s["countryCode"], s["region"])
        if method == "getSession":
            c = need(m, "output_credentials_dict")()
            return c and {"token": c["token"], "accountId": c["account_id"], "countryCode": c["country_code"],
                          "region": c["current_region"]}
        if method == "restoreSession":
            return await need(m, "load_credentials_from_file")(self.file)
        if method == "callApi":
            body, status = await m.async_call_api(*args)
            return [wire(body), status]
        if method == "concurrent":
            async def one(c):
                try:
                    body, status = await m.async_call_api(*c)
                    return {"result": [wire(body), status]}
                except Exception as e:  # noqa: BLE001
                    return {"error": failure(e)}
            out = await asyncio.gather(*(one(c) for c in args[0]))
            return sorted(out, key=dumps)
        if method == "getByName":
            d = m.devices.get_by_name(*args)
            return d.cid if d is not None else None
        if method == "deviceExists":
            return m.devices.device_exists(*args)
        raise KeyError(method)


# --------------------------------------------------------------------------- scenarios


class Step:
    def __init__(self, method, args, replies, rest=None, wait=0):
        self.method, self.args, self.replies, self.rest, self.wait = method, list(args), list(replies), rest, wait


def op(method, *replies, args=(), rest=None, wait=0):
    return Step(method, args, replies, rest, wait)


SCENARIOS = []


def scenario(sid, *steps, options=None, stored=None):
    SCENARIOS.append((sid, list(steps), options or {}, stored))


async def run(sid, steps, options, stored):
    Clock.now = float(NOW)
    cache = getattr(Helpers.get_device_attributes, "cache_clear", None)
    if cache:
        cache()
    with tempfile.TemporaryDirectory() as tmp:
        c = Client(options, stored, tmp)
        before = c.state()
        trace = {"id": sid}
        if options:
            trace["options"] = options
        if stored is not None:
            trace["stored"] = stored
        trace["initialState"] = before
        trace["steps"] = []
        for i, s in enumerate(steps):
            Clock.now += s.wait
            c.session.load(s.replies, s.rest)
            # Defaults left out: no args, no calls, result null, no state change.
            step = {"method": s.method}
            if s.args:
                step["args"] = wire(s.args)
            if Clock.now != NOW:
                step["now"] = int(Clock.now)
            step["calls"] = c.session.calls
            try:
                result = await asyncio.wait_for(c.call(s.method, s.args), 10)
                if result is not None:
                    step["result"] = result
            except TimeoutError:
                sys.exit(f"ERROR: core trace {sid} step {i} ({s.method}) hung")
            except Exception as e:  # noqa: BLE001
                step["error"] = failure(e)
            if not step["calls"]:
                del step["calls"]
            if c.session.unscripted:
                warn(f"core trace {sid} step {i} ({s.method}) made {c.session.unscripted} unscripted request(s)")
            if c.session.queue:
                warn(f"core trace {sid} step {i} ({s.method}) left {len(c.session.queue)} response(s) unused")
                step["unused"] = [r.record() for r in c.session.queue]
            after = c.state()
            changed = {k: v for k, v in after.items() if dumps(v) != dumps(before.get(k))}
            if changed:
                step["state"] = changed
            before = after
            trace["steps"].append(step)
        return trace


# ---- responses

L = call_json.LoginResponses
DROP = object()


def fixture(name):
    body = getattr(L, name, None)
    if not isinstance(body, dict):
        sys.exit(f"ERROR: call_json.LoginResponses.{name} is missing; update tools/pyvesync/gen_core_golden.py")
    return wire(body)


def edit(body, **changes):
    """Copy of a response with top-level fields changed."""
    out = copy.deepcopy(body)
    for k, v in changes.items():
        if v is DROP:
            out.pop(k, None)
        else:
            out[k] = v
    return out


def res(body, **changes):
    """Copy of a response with result fields changed."""
    return edit(body, result=edit(body["result"], **changes))


def slim(body, model):
    """Drop the profile fields the response model does not declare."""
    from pyvesync.models import vesync_models
    cls = getattr(vesync_models, model, None)
    if not dataclasses.is_dataclass(cls):
        return body
    keep = {f.metadata.get("alias") or f.name for f in dataclasses.fields(cls)}
    return edit(body, module=DROP, stacktrace=DROP, result={k: v for k, v in body["result"].items() if k in keep})


def env(result=None, code=0, msg="request success"):
    return {"traceId": "TRACE_ID", "code": code, "msg": msg, "result": result}


def err(code, msg="refused"):
    return env(None, code, msg)


CODES = {}
for _code, _info in errors.ErrorCodes.errors.items():
    CODES.setdefault(_info.name, int(_code))


def code(name, fallback):
    return CODES.get(name, fallback)


TOKEN = err(code("TOKEN_EXPIRED", -11001000), "token expired")
BAD_PASSWORD = err(code("PASSWORD_ERROR", -11201000), "wrong password")
SERVER = err(code("INTERNAL_ERROR", -11102000), "internal error")
LIMITED = err(code("REQUEST_TOO_FREQUENT", -16906000), "too frequent")
REFUSED = err(code("METHOD_NOT_FOUND", -11004000), "refused")
EXPIRED_CODE = err(code("LOGIN_AUTH_CODE_EXPIRED", -11265000), "auth code expired")
WRONG_CODE = err(code("TFA_VERIFICATION_CODE_NOT_MATCH", -11231000), "wrong code")
CHALLENGE_GONE = err(code("BIZ_TOKEN_EXPIRED", -11252000), "challenge expired")
DEVICE_OFFLINE = err(code("AIRPURGE_OFFLINE", -11300027), "device offline")
UNKNOWN = err(987654, "mystery")

AUTH_FULL = fixture("GET_TOKEN_RESPONSE_SUCCESS")
LOGIN_FULL = fixture("LOGIN_RESPONSE_SUCCESS")
CROSS_FULL = fixture("LOGIN_RESPONSE_CROSS_REGION")
AUTH = slim(AUTH_FULL, "RespGetTokenResultModel")
LOGIN = slim(LOGIN_FULL, "RespLoginTokenResultModel")
CROSS = slim(CROSS_FULL, "RespLoginTokenResultModel")
CHALLENGE = fixture("TWO_FACTOR_REQUIRED")
EMAIL_SENT = fixture("EMAIL_CODE_SENT")
VERIFIED = fixture("TWO_FACTOR_SUCCESS")
VERIFIED_BACKUP = res(VERIFIED, newBackupCode="50736284")
TRUSTED = fixture("TRUST_DEVICE_SUCCESS")
OK = env({"done": True})

ACCOUNT = LOGIN["result"]["accountID"]
SESSION = {"token": "old_token", "accountId": ACCOUNT, "countryCode": "US", "region": "US"}


def issued(token="new_token", **kw):
    return res(LOGIN, token=token, **kw)


def moved(country="DE", region="EU", **kw):
    return res(CROSS, countryCode=country, currentRegion=region, **kw)


def relogin(token="new_token"):
    return [AUTH, issued(token)]


def authed(**kw):
    return op("setCredentials", args=[{**SESSION, **kw}])


def login(*replies, **kw):
    return op("login", *replies, **kw)


def challenged(**kw):
    return login(res(CHALLENGE, **kw))


def email(*replies, **kw):
    return op("sendTwoFactorEmailCode", *replies, **kw)


def verify(*replies, code="123456", method=None, **kw):
    return op("completeTwoFactorLogin", *replies, args=[code] if method is None else [code, method], **kw)


def trust(*replies, args=(), **kw):
    return op("setDeviceTrust", *replies, args=args, **kw)


def devices(*replies, **kw):
    return op("getDevices", *replies, **kw)


def update(*replies, **kw):
    return op("update", *replies, **kw)


def poll(*replies, **kw):
    return op("updateAllDevices", *replies, **kw)


def firmware(*replies, **kw):
    return op("checkFirmware", *replies, **kw)


API_PATH = "/cloud/v2/deviceManaged/bypassV2"


def api_args(token="old_token"):
    return [API_PATH, "post", {"method": "bypassV2", "token": token, "accountID": ACCOUNT, "cid": "sample-cid"},
            {"User-Agent": "test-agent"}]


def api(*replies, token="old_token", **kw):
    return op("callApi", *replies, args=api_args(token), **kw)


# ---- devices

ENTRIES = {e.setup_entry: e for f in LOOKUP_ORDER for e in getattr(device_map, f"{f}_modules")}
FIRST = {f: getattr(device_map, f"{f}_modules")[0].setup_entry for f in LOOKUP_ORDER}


def model(preferred, family="purifier"):
    return preferred if preferred in ENTRIES else FIRST[family]


def item(entry, **kw):
    raw = wire(call_json.DeviceList.device_list_item(ENTRIES[entry]))
    raw["type"] = raw.get("type") or plain(ENTRIES[entry].product_line)
    return edit({k: v for k, v in raw.items() if v is not None}, **kw)


def listing(*items):
    body = wire(call_json.DeviceList.device_list_response([]))
    body["result"].update(list=list(items), total=len(items))
    return body


EMPTY = listing()
PURIFIER = model("Core300S")
DEV = item(PURIFIER)
CID = DEV["cid"]


def status_of(entry):
    """Upstream status fixture for a device, with the power switched off so a poll visibly changes state."""
    for name in ("call_json_purifiers", "call_json_fans"):
        tables = getattr(sys.modules.get(name), "DETAILS_RESPONSES", None)
        body = dict.get(tables, entry) if isinstance(tables, dict) else None
        if body is None or callable(body):
            continue
        body = edit(wire(body[0] if isinstance(body, tuple) else body), module=DROP, stacktrace=DROP)
        inner = body.get("result", {}).get("result") if isinstance(body.get("result"), dict) else None
        if isinstance(inner, dict):
            if "enabled" in inner:
                inner["enabled"] = False
            if "powerSwitch" in inner:
                inner["powerSwitch"] = 0
            return body
    warn(f"no status fixture for {entry}; polling traces use an empty status")
    return env({"traceId": "TRACE_ID", "code": 0, "result": {}})


STATUS = status_of(PURIFIER)


def fw(cid, *infos, **kw):
    return edit({"deviceCid": cid, "deviceName": f"{cid} name", "code": 0, "msg": None,
                 "firmUpdateInfos": [{"currentVersion": cur, "latestVersion": new, "releaseNotes": "",
                                      "pluginName": "mainFw" if main else "mcuFw", "isMainFw": main}
                                     for cur, new, main in infos]}, **kw)


def fw_list(*items):
    return env({"cidFwInfoList": list(items)})


# ---- error sweep

def sweep_codes(*every):
    """(label, code, type): one code of each error type, plus every code of the types in `every`."""
    out, seen = [], set()
    for c, info in errors.ErrorCodes.errors.items():
        kind = plain(info.error_type)
        if kind in every or kind not in seen:
            out.append((f"{kind}.{info.name}", int(c), kind))
        seen.add(kind)
    return out


def sample_codes(skip=()):
    return [(label, c) for label, c, kind in sweep_codes() if kind not in skip]


def build():
    # ---------------------------------------------------------------- login
    scenario("login::success", login(AUTH_FULL, LOGIN_FULL), op("getSession"), devices(EMPTY))
    scenario("login::eu-country", login(AUTH, issued(countryCode="DE", currentRegion="EU")), devices(EMPTY),
             options={"countryCode": "de", "timeZone": "Europe/Berlin"})
    scenario("login::country-from-response", login(AUTH, issued(countryCode="CA")), login(AUTH, issued("second")))
    scenario("login::no-credentials", login(), op("reauthenticate"), options={"username": "", "password": ""})
    scenario("login::no-password", login(), options={"password": ""})
    scenario("login::before-login", devices(), update(), poll(), firmware(), trust(), email(), verify(),
             op("getSession"), op("clearCredentials"))
    scenario("login::failed-relogin-keeps-token", authed(), login(REFUSED), update(), login(BAD_PASSWORD),
             update(), login(*relogin()), update(EMPTY))
    # A failed first login leaves the client as it was, so one trace can walk through the codes.
    scenario("login::auth-errors", *[login(err(c)) for _, c, _ in sweep_codes(
        "auth_error", "two_factor_error", "biz_token_error", "token_error")], login(UNKNOWN))
    scenario("login::exchange-errors", *[login(AUTH, err(c)) for _, c in sample_codes(("cross_region",))],
             login(AUTH, EXPIRED_CODE), login(AUTH, err(EXPIRED_CODE["code"] - 129)), login(AUTH, UNKNOWN))
    scenario("login::error-without-message", login(err(987654, None)), login(AUTH, err(987654, None)),
             login(AUTH, err(987654, "")))
    for label, r in (("http-503", http(503)), ("http-401", http(401)), ("network", OFFLINE), ("empty", None)):
        scenario(f"login::transport::{label}", login(r), login(AUTH, r))
    for label, body in (
        ("no-trace-id", edit(AUTH, traceId=DROP)), ("no-result", edit(AUTH, result=DROP)),
        ("null-result", edit(AUTH, result=None)), ("login-result", LOGIN),
        ("no-account", res(AUTH, accountID=None)), ("blank-account", res(AUTH, accountID=" ")),
        ("no-code", res(AUTH, authorizeCode=None)), ("numeric-code", res(AUTH, authorizeCode=5)),
    ):
        scenario(f"login::malformed-auth::{label}", login(body))
    for label, body in (
        ("no-trace-id", edit(LOGIN, traceId=DROP)), ("no-msg", edit(LOGIN, msg=DROP)),
        ("no-result", edit(LOGIN, result=DROP)), ("null-result", edit(LOGIN, result=None)),
        ("auth-result", AUTH), ("no-token", res(LOGIN, token=DROP)),
    ):
        scenario(f"login::malformed-exchange::{label}", login(AUTH, body))
    # Documented divergences, adjusted in core-golden.test.ts.
    scenario("login::divergence::empty-token", login(AUTH, issued("")))
    scenario("login::divergence::null-country", login(AUTH, issued(countryCode=None)))
    scenario("login::divergence::region-conflict", login(AUTH, err(-11261022, "access region conflict error.")))

    # ---------------------------------------------------------------- cross-region
    scenario("cross-region::us-to-eu",
             login(AUTH, res(CROSS_FULL, countryCode="DE", currentRegion="EU"), issued(countryCode="DE")),
             devices(EMPTY), login(AUTH, issued("second", countryCode="AT")), op("reauthenticate", *relogin("third")))
    scenario("cross-region::eu-to-us", login(AUTH, moved("CA", "US"), issued(countryCode="CA")), devices(EMPTY),
             options={"countryCode": "FR"})
    scenario("cross-region::same-region", login(AUTH, moved("JP", "US"), issued(countryCode="JP")))
    scenario("cross-region::several-hops", login(
        AUTH, moved("DE", "EU"), moved("US", "US", bizToken="hop2"), moved("GB", "EU", bizToken="hop3"),
        issued(countryCode="GB")))
    scenario("cross-region::empty-biz-token", login(AUTH, moved(bizToken=""), issued(countryCode="DE")))
    scenario("cross-region::missing-biz-token", login(AUTH, moved(bizToken=DROP), issued(countryCode="DE")))
    scenario("cross-region::retry-fails", login(AUTH, moved(), EXPIRED_CODE), login(AUTH, issued(countryCode="DE")))
    scenario("cross-region::null-result", login(AUTH, edit(CROSS, result=None)))
    scenario("cross-region::missing-result", login(AUTH, edit(CROSS, result=DROP)))
    scenario("cross-region::auth-result", login(AUTH, edit(CROSS, result=AUTH["result"])))
    scenario("cross-region::divergence::unknown-region", login(AUTH, moved("DE", "MARS")))
    scenario("cross-region::divergence::missing-region", login(AUTH, moved("DE", DROP)))
    scenario("cross-region::divergence::too-many-hops", login(
        AUTH, moved("DE", "EU"), moved("US", "US"), moved("DE", "EU"), moved("US", "US"), issued()))

    # ---------------------------------------------------------------- two-factor
    scenario("two-factor::email", challenged(), update(),
             email(res(EMAIL_SENT, verifiedEmail="u***@example.com")), verify(VERIFIED, issued()),
             devices(EMPTY), verify(), email())
    scenario("two-factor::otp", challenged(accountID=ACCOUNT), verify(VERIFIED, issued(), code=" 012 345 ",
                                                                       method="otp"))
    scenario("two-factor::backup-code", challenged(),
             verify(VERIFIED_BACKUP, issued(), code="0981 7263", method="backupCode"),
             op("reauthenticate", *relogin("second")), login(*relogin("third")))
    scenario("two-factor::default-is-first-method", challenged(mfaMethodList=["sms", "otp", "email", "otp"]),
             verify(VERIFIED, issued()))
    scenario("two-factor::invalid-input", challenged(mfaMethodList=["unknown", "otp"]), email(),
             verify(method="email"), verify(method="other"), verify(code=" "), verify(code=""),
             verify(code=123, method="otp"), op("clearCredentials"), verify())
    scenario("two-factor::unusable-challenges", *[challenged(**kw) for kw in (
        {"bizToken": None}, {"bizToken": " "}, {"bizToken": True}, {"mfaMethodList": []},
        {"mfaMethodList": None}, {"mfaMethodList": ["unknown"]}, {"mfaMethodList": {"email": None}},
    )], update())
    scenario("two-factor::email-responses", challenged(), email(EMAIL_SENT), email(edit(EMAIL_SENT, result={})),
             email(edit(EMAIL_SENT, result=None)), email(edit(EMAIL_SENT, result=DROP)),
             email(res(EMAIL_SENT, accountLockTimeInSec="soon")), email(edit(EMAIL_SENT, traceId=DROP)),
             email(None), email(http(502)), email(OFFLINE))
    # These errors end the challenge, so each gets its own trace.
    for label, c, kind in sweep_codes("biz_token_error"):
        if kind == "biz_token_error":
            scenario(f"two-factor::challenge-ended::{label}", challenged(), verify(err(c)), update())
    scenario("two-factor::challenge-ended-on-email", challenged(), email(CHALLENGE_GONE), update())
    kept = [err(c) for _, c, kind in sweep_codes("two_factor_error") if kind != "biz_token_error"]
    scenario("two-factor::email-errors", challenged(), *[email(r) for r in kept])
    scenario("two-factor::verify-errors", challenged(), *[verify(r) for r in kept], update())
    scenario("two-factor::retry-after-wrong-code", challenged(), verify(WRONG_CODE),
             verify(err(WRONG_CODE["code"], None)), verify(None), verify(http(500)), verify(OFFLINE),
             verify(VERIFIED, issued()))
    scenario("two-factor::switch-method", challenged(), email(err(code("VERIFICATION_CODE_SEND_RESTRICTED",
                                                                       -11264000))),
             verify(VERIFIED, issued(), method="otp"))
    scenario("two-factor::incomplete-authorization", challenged(), verify(res(VERIFIED, authorizeCode=None)),
             update(), challenged(), verify(res(VERIFIED_BACKUP, accountID=None)))
    scenario("two-factor::fresh-login-discards-challenge", challenged(), login(REFUSED), verify(), update(),
             challenged(), authed(), verify(), update(EMPTY))
    scenario("two-factor::cross-region", challenged(),
             verify(VERIFIED, moved(), issued(countryCode="DE")), trust(TRUSTED))
    scenario("two-factor::exchange-fails", challenged(), verify(VERIFIED_BACKUP, SERVER, method="backupCode"),
             update(), login(*relogin()))
    scenario("two-factor::exchange-failures", *[s for body in (
        EXPIRED_CODE, edit(LOGIN, result=None), edit(LOGIN, result=DROP), moved("DE", DROP), moved("DE", "MARS"),
        None, http(503),
    ) for s in (challenged(), verify(VERIFIED, body))])
    scenario("two-factor::exchange-fails-after-hop", challenged(), verify(VERIFIED, moved(), edit(LOGIN, result=None)))
    scenario("two-factor::blank-backup-code", challenged(), verify(res(VERIFIED, newBackupCode=" "), issued()))

    # ---------------------------------------------------------------- trust
    scenario("trust::success", authed(), trust(TRUSTED), trust(TRUSTED, args=[True]), trust(TRUSTED, args=[False]),
             trust(TRUSTED, args=[False, " other-terminal "]))
    scenario("trust::after-two-factor", challenged(), verify(VERIFIED_BACKUP, issued()), trust(TRUSTED),
             trust(REFUSED))
    scenario("trust::invalid-input", authed(), trust(args=[1]), trust(args=["false"]), trust(args=[True, ""]),
             trust(args=[True, "   "]), trust(args=[False, 1]))
    scenario("trust::errors", authed(), trust(None), trust({"code": False}), trust(edit(TRUSTED, code=False)),
             trust({"code": 0, "result": None}), trust(err(987654, None)), trust(SERVER), trust(LIMITED),
             trust(BAD_PASSWORD), trust(http(404)), trust(OFFLINE))
    scenario("trust::relogin", authed(), trust(TOKEN, *relogin(), TRUSTED))
    scenario("trust::relogin-challenge-keeps-backup-code", challenged(),
             verify(VERIFIED_BACKUP, issued(), method="backupCode"), trust(TOKEN, CHALLENGE), update())
    scenario("trust::relogin-rejected", authed(), trust(TOKEN, BAD_PASSWORD), update())

    # ---------------------------------------------------------------- credentials
    scenario("credentials::set-and-clear", authed(countryCode="de", region="EU"), op("getSession"),
             devices(listing(DEV)), op("clearCredentials"), op("getSession"), devices(), update(),
             login(AUTH, issued(countryCode="DE")))
    scenario("credentials::divergence::lowercase-region", authed(countryCode="DE", region="eu"))
    stored = {"token": "stored_token", "account_id": ACCOUNT, "country_code": "DE", "current_region": "EU"}
    scenario("credentials::stored-session", op("restoreSession"), op("getSession"),
             devices(TOKEN, AUTH, issued(countryCode="DE"), EMPTY), op("clearCredentials"), stored=stored)

    # ---------------------------------------------------------------- discovery
    fleet = [item(e) for e in FIRST.values()]
    scenario("discovery::every-family", authed(), devices(listing(*fleet)))
    other = item(model("Classic300S", "humidifier"), cid="HUM-1", deviceName="Living Room Mist")
    scenario("discovery::refresh", authed(), devices(listing(DEV)), devices(listing(DEV, other)),
             op("getByName", args=["Living Room Mist"]), op("getByName", args=["living room mist"]),
             op("getByName", args=["living-room MIST", True]), op("getByName", args=["kitchen", True]),
             op("deviceExists", args=[CID]), op("deviceExists", args=["nope"]),
             devices(listing(other)), devices(listing(DEV, other)), devices(EMPTY))
    scenario("discovery::duplicate-entry", authed(), devices(listing(DEV, DEV)))
    scenario("discovery::unknown-device", authed(),
             devices(listing(edit(DEV, cid="X1", deviceType="NOT_A_DEVICE_TYPE", configModule="NONE"), DEV)))
    by_module = next((e for e in ENTRIES.values() if e.config_modules and not e.dev_types), None)
    if by_module is not None:
        scenario("discovery::by-config-module", authed(),
                 devices(listing(item(by_module.setup_entry, deviceType="UNLISTED"))))
    full = edit(DEV, deviceImg="https://img.example/d.png", currentFirmVersion="1.0.4", deviceStatus="off",
                connectionStatus="offline", isOwner=False, mode="auto", speed="2",
                extension={"airQuality": 5, "airQualityLevel": 1, "mode": "auto", "fanSpeedLevel": "2"})
    minimal = {k: DEV[k] for k in ("deviceRegion", "isOwner", "deviceName", "cid", "connectionType", "deviceType",
                                   "type", "configModule")}
    scenario("discovery::entry-shapes", authed(), devices(listing(
        full,
        edit(minimal, cid="MIN-1"),
        edit(DEV, cid=None, uuid="UUID-ONLY"),
        edit(DEV, cid=DROP, uuid=None, macID="MAC-ONLY"),
        edit(DEV, cid="PROP-1", deviceStatus="off", connectionStatus="offline",
             deviceProp={"powerSwitch": 1, "connectionStatus": "online", "wifiMac": "AA:BB"}),
    )))
    outdoor = next((e.setup_entry for e in ENTRIES.values() if "subDeviceNo" in item(e.setup_entry)), None)
    if outdoor:
        a, b = item(outdoor, subDeviceNo=1), item(outdoor, subDeviceNo=2, deviceName="Socket B")
        scenario("discovery::sub-devices", authed(), devices(listing(a, b)),
                 op("deviceExists", args=[a["cid"], 2]), op("deviceExists", args=[a["cid"]]),
                 firmware(fw_list(fw(a["cid"], ("1.0", "1.1", True)))), devices(EMPTY))
    scenario("discovery::errors", authed(), *[devices(err(c)) for _, c in sample_codes(("token_error",))])
    scenario("discovery::transport", authed(), devices(None), devices(http(500)), devices(OFFLINE),
             devices(err(987654, None)), update(UNKNOWN))
    scenario("discovery::malformed-keeps-devices", authed(), devices(listing(DEV)),
             devices(edit(EMPTY, result=DROP)), devices(edit(EMPTY, result=None)), devices(edit(EMPTY, result=[])),
             devices(edit(EMPTY, result={})), devices(res(EMPTY, list=None)), devices(listing(5)),
             devices(listing({"deviceType": DEV["deviceType"]})))
    scenario("discovery::divergence::renamed", authed(), devices(listing(DEV)),
             devices(listing(edit(DEV, deviceName="Renamed"))))
    scenario("discovery::divergence::sparse-entry", authed(),
             devices(env({"list": [{"deviceType": DEV["deviceType"], "cid": CID}]})))

    # ---------------------------------------------------------------- polling
    scenario("polling::update", authed(), update(listing(DEV), STATUS), poll(DEVICE_OFFLINE), poll(STATUS))
    scenario("polling::failures-are-contained", authed(), devices(listing(DEV)), poll(SERVER), poll(LIMITED),
             poll(BAD_PASSWORD), poll(http(500)), poll(OFFLINE), poll(None), poll(UNKNOWN))
    scenario("polling::relogin", authed(), devices(listing(DEV)), poll(TOKEN, *relogin(), STATUS), poll(STATUS))
    scenario("polling::relogin-fails", authed(), devices(listing(DEV)), poll(TOKEN, SERVER),
             poll(TOKEN, *relogin(), TOKEN))
    scenario("polling::relogin-rejected", authed(), devices(listing(DEV)), poll(TOKEN, BAD_PASSWORD), update())
    scenario("polling::relogin-challenged", authed(), devices(listing(DEV)), poll(TOKEN, CHALLENGE), update(),
             verify(VERIFIED, issued()), update(listing(DEV), STATUS))

    # ---------------------------------------------------------------- firmware
    b2, c3, d4 = (edit(DEV, cid=f"FW-{i}", deviceName=f"FW {i}") for i in (2, 3, 4))
    scenario("firmware::versions", authed(), devices(listing(DEV, b2, c3, d4)), firmware(fw_list(
        fw(CID, ("2.0.00", "2.0.00", True)),
        fw("FW-2", ("1.0.10", "1.0.10", False), ("2.0.02", "2.1.00", True), ("0.9", "0.9", False)),
        fw("FW-3", ("1.0", "1.0", False), ("1.5", "1.6", False)),
        fw("FW-4", code=DEVICE_OFFLINE["code"], msg="device offline"),
        fw("NOT-MINE", ("9", "9", True)),
    )), firmware(fw_list(fw(CID), fw("FW-2", ("2.1.00", "2.1.00", True), ("3", "4", True)))))
    scenario("firmware::offline-devices", authed(),
             devices(listing(DEV, edit(b2, connectionStatus="offline"))), firmware(fw_list()),
             devices(listing(b2)), firmware())
    scenario("firmware::errors", authed(), devices(listing(DEV)),
             firmware(edit(DEVICE_OFFLINE, result=DROP)), firmware(UNKNOWN), firmware(SERVER), firmware(LIMITED),
             firmware(None), firmware(http(500)), firmware(OFFLINE), firmware(TOKEN, *relogin(),
                                                                              fw_list(fw(CID, ("1", "2", True)))))
    scenario("firmware::divergence::malformed", authed(), devices(listing(DEV)), firmware(env({})),
             firmware(edit(env(), result=DROP)), firmware(fw_list({"code": 0})))

    # ---------------------------------------------------------------- re-login
    scenario("relogin::explicit", authed(), op("reauthenticate", SERVER), op("reauthenticate", REFUSED),
             op("reauthenticate", *relogin()), op("reauthenticate", BAD_PASSWORD), update(), login(SERVER),
             update(), login(BAD_PASSWORD), login(*relogin("second")), update(EMPTY))
    scenario("relogin::explicit-challenge", authed(), op("reauthenticate", CHALLENGE),
             op("reauthenticate", CHALLENGE), op("reauthenticate", *relogin()))
    scenario("relogin::retries-with-new-token", authed(), api(TOKEN, *relogin(), OK), api(OK, token="new_token"),
             api(TOKEN, *relogin("third"), OK, token="new_token"))
    scenario("relogin::discovery", authed(accountId="previous_id"), devices(TOKEN, *relogin(), listing(DEV)))
    scenario("relogin::header-token", authed(), op("callApi", TOKEN, *relogin(), OK, args=[
        "/v1/device/sample-cid/detail", "get", None, {"accountId": ACCOUNT, "tk": "old_token", "tz": "UTC"}]))
    scenario("relogin::no-token-in-request", authed(), op("callApi", TOKEN, args=[API_PATH, "post", {"a": 1}, None]),
             api(TOKEN, token=""))
    scenario("relogin::stale-token", authed(), api(TOKEN, OK, token="older_token"))
    scenario("relogin::retry-rejected", authed(), api(TOKEN, *relogin(), TOKEN))
    scenario("relogin::across-regions", authed(), api(TOKEN, AUTH, moved(), issued(countryCode="DE"), OK))
    scenario("relogin::without-password", authed(), api(TOKEN), options={"username": "", "password": ""})
    for label, c, kind in sweep_codes("auth_error"):
        first = CHALLENGE if kind == "two_factor_required" else err(c)
        scenario(f"relogin::fails::{label}", authed(), api(TOKEN, first, rest=err(c)), update(rest=EMPTY))
    scenario("relogin::transient-failures", authed(), api(TOKEN, None), api(TOKEN, OFFLINE),
             api(TOKEN, AUTH, EXPIRED_CODE), api(TOKEN, *relogin(), OK, wait=const.REAUTH_WINDOW_SECONDS + 1))
    scenario("relogin::divergence::lockout", authed(), api(TOKEN, err(code("ACCOUNT_LOCK", -11247000), "locked")),
             api(TOKEN, *relogin(), OK))
    scenario("relogin::rejected-until-login", authed(), api(TOKEN, BAD_PASSWORD), api(TOKEN), update(),
             api(OK), login(*relogin()), api(TOKEN, *relogin("second"), OK, token="new_token"))
    scenario("relogin::rejected-then-credentials", authed(), api(TOKEN, BAD_PASSWORD), authed(token="fresh"),
             api(TOKEN, *relogin(), OK, token="fresh"))
    scenario("relogin::challenged", authed(), api(TOKEN, CHALLENGE), update(), api(TOKEN),
             verify(VERIFIED, issued()), api(TOKEN, *relogin("second"), OK, token="new_token"))
    scenario("relogin::challenge-expired", authed(), api(TOKEN, CHALLENGE), verify(CHALLENGE_GONE), update(),
             api(TOKEN), login(*relogin()), update(EMPTY))
    cap, window = const.MAX_API_REAUTH_RETRIES, const.REAUTH_WINDOW_SECONDS
    scenario("relogin::cap", authed(), *[api(TOKEN, *relogin("old_token"), TOKEN) for _ in range(cap)],
             api(TOKEN), api(TOKEN, wait=window), api(TOKEN, *relogin(), OK, wait=1))
    scenario("relogin::cap-reset-after-challenge", authed(),
             *[api(TOKEN, *relogin("old_token"), TOKEN) for _ in range(cap - 1)], api(TOKEN, CHALLENGE),
             verify(VERIFIED, issued("old_token")), api(TOKEN, *relogin(), OK))
    scenario("relogin::concurrent", authed(), op("concurrent", TOKEN, TOKEN, *relogin(), OK, OK,
                                                 args=[[api_args(), api_args()]]))
    scenario("relogin::concurrent-same-token", authed(), op("concurrent", TOKEN, TOKEN, *relogin("old_token"),
                                                            OK, OK, args=[[api_args(), api_args()]]))
    scenario("relogin::concurrent-failure", authed(), op("concurrent", TOKEN, TOKEN, SERVER,
                                                         args=[[api_args(), api_args()]]))

    # ---------------------------------------------------------------- transport
    scenario("transport::errors", authed(), *[api(err(c)) for _, c in sample_codes(("token_error",))])
    scenario("transport::shapes", authed(), api(OK), api(None), api([1, 2]), api("text"), api({}),
             api(env({"code": TOKEN["code"]}), *relogin(), OK), api(http(429)), api(OFFLINE))


def share_bodies(traces):
    """Move request fields that every call to an endpoint sends unchanged into one template per endpoint."""
    by_path = {}
    for t in traces:
        for s in t["steps"]:
            for call in s.get("calls", []):
                if isinstance(call.get("body"), dict):
                    by_path.setdefault(urlsplit(call["url"]).path, []).append(call)
    templates = {}
    for path, calls in by_path.items():
        first = calls[0]["body"]
        shared = {k: v for k, v in first.items()
                  if all(k in c["body"] and dumps(c["body"][k]) == dumps(v) for c in calls[1:])}
        if not shared:
            continue
        templates[path] = shared
        for c in calls:
            c["body"] = {k: v for k, v in c["body"].items() if k not in shared}
    return templates


def surface():
    """Public members of the client classes, so that members added upstream get noticed."""
    m = VeSync("", "")
    out = {}
    for cls in (type(m), type(m.auth), type(m.devices)):
        names = set()
        for c in cls.__mro__:
            if not c.__module__.startswith("pyvesync"):
                continue
            for n, v in vars(c).items():
                for name in (v if n == "__slots__" else [n]):
                    if not name.startswith("_"):
                        names.add(name)
        out[cls.__name__] = sorted(names)
    return out


def main():
    build()
    ids = [s[0] for s in SCENARIOS]
    dupes = {i for i in ids if ids.count(i) > 1}
    if dupes:
        sys.exit(f"ERROR: duplicate core trace ids: {sorted(dupes)}")

    async def run_all():
        return [await run(*s) for s in SCENARIOS]

    traces = asyncio.run(run_all())
    version = tomllib.loads((checkout / "pyproject.toml").read_text())["project"]["version"]
    try:
        commit = subprocess.check_output(["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True,
                                         stderr=subprocess.DEVNULL).strip()
    except Exception:  # noqa: BLE001
        commit = "unknown"
    # Most traces start from the same state.
    common = traces[0]["initialState"]
    for t in traces:
        if t["initialState"] == common:
            del t["initialState"]
    head = {"pyvesyncVersion": version, "commit": commit, "now": NOW, "client": CLIENT,
            "surface": surface(), "unscripted": UNSCRIPTED.record(), "initialState": common,
            "bodyTemplates": share_bodies(traces)}
    text = "{" + "".join(f"{dumps(k)}:{dumps(v)},\n" for k, v in head.items())
    text += '"traces":[\n' + ",\n".join(dumps(t) for t in traces) + "\n]}\n"
    out = root / "test" / "fixtures" / "shared" / "core.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, out)
    steps = sum(len(t["steps"]) for t in traces)
    print(f"pyvesync {version}: {len(traces)} core traces, {steps} steps written to {out} "
          f"({out.stat().st_size // 1024} KiB)")


main()
