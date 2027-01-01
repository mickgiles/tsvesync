"""Drives pyvesync devices against canned responses, and replays recorded traces to verify them."""

from __future__ import annotations

import asyncio
import copy

import orjson
from defaults import TestDefaults
from pyvesync import VeSync
from pyvesync.models.vesync_models import ResponseDeviceDetailsModel

import trace_core as core
from trace_core import REC, dumps


class Driver:
    def __init__(self, manager_info):
        self.info = manager_info
        self.loop = asyncio.new_event_loop()
        self.queue = []
        self.default = (None, 200)
        self.raises = False
        VeSync.async_call_api = core._api_wrapper(self._api, False)
        REC.active = True
        self.configure(manager_info, False)

    def configure(self, info, raises):
        m = VeSync(TestDefaults.email, TestDefaults.password)
        m.redact = False
        m.time_zone = info["timeZone"]
        m.enabled = True
        m.auth._token = info["token"]
        m.auth._account_id = info["accountId"]
        m.auth._country_code = info["countryCode"]
        m.auth._current_region = info["region"]
        self.manager = m
        self.raises = REC.raises = raises

    def close(self):
        REC.active = False
        REC.raises = False
        REC.reset()
        self.loop.close()

    async def _api(self, *args, **kwargs):
        resp, status = self.queue.pop(0) if self.queue else self.default
        if callable(resp):
            body = kwargs.get("json_object", args[2] if len(args) > 2 else None)
            resp = resp(core.wire(body))
        if not self.raises:
            return copy.deepcopy(resp), status
        # Same transport-level checks as the real VeSync.async_call_api.
        try:
            return VeSync._api_response_wrapper(b"" if resp is None else orjson.dumps(resp), status)
        except Exception as e:
            e.trace_response = (copy.deepcopy(resp), status)
            raise

    def build(self, raw, now=core.FIXED_NOW):
        REC.reset()
        core.Clock.now = float(now)
        self.manager.devices.clear()
        self.manager.devices.add_device_from_model(
            ResponseDeviceDetailsModel.from_dict(copy.deepcopy(raw)), self.manager
        )
        devs = list(self.manager.devices)
        return REC.trace_for(devs[0]) if devs else None

    def call(self, tr, method, args=(), kwargs=None, resp=None, status=200, queue=None):
        self.default = (resp, status)
        self.queue = list(queue or [])
        n = len(tr.steps)
        try:
            self.loop.run_until_complete(getattr(tr.device, method)(*args, **(kwargs or {})))
        except Exception:
            pass
        if tr.skip:
            raise RuntimeError(f"{tr.entry.setup_entry}.{method}: {tr.skip}")
        return tr.steps[n]


# --------------------------------------------------------------------------- replay

CONVERSIONS = (int, bool)


def _replay(drv, trace, meta, overrides):
    """Return (index, reason) of the first diverging step, or None."""
    drv.configure({**drv.info, **trace.get("manager", {})}, bool(trace.get("raises")))
    tr = drv.build(trace["device"], trace["steps"][0]["now"])
    if tr is None or tr.skip:
        return 0, "cannot rebuild device"
    if core.camelize(tr.initial) != trace["initialState"] or core.camelize(tr.caps) != trace["capabilities"]:
        return 0, "initial state differs"
    targets = {"device": tr.device, "state": tr.device.state, "state2": tr.extra}
    for i, (step, m) in enumerate(zip(trace["steps"], meta)):
        core.Clock.now = float(step["now"])
        for target, k, v in m["seeds"]:
            setattr(targets[target], k, copy.deepcopy(v))
        queue = [(overrides.get((i, j), c["response"]), c["status"]) for j, c in enumerate(step["calls"])]
        try:
            got = drv.call(tr, m["method"], copy.deepcopy(m["args"]), copy.deepcopy(m["kwargs"]), queue=queue)
        except Exception as e:
            return i, str(e)
        for key in ("args", "kwargs", "result", "error", "state", "stateChamber2", "seed"):
            if dumps(got.get(key)) != dumps(step.get(key)):
                return i, f"{key} differs"
        strip = lambda calls: dumps([{k: v for k, v in c.items() if k != "response"} for c in calls])  # noqa: E731
        if strip(got["calls"]) != strip(step["calls"]):
            return i, "calls differ"
    return None


def verify(drv, trace, meta):
    """Replay a trace from its serialized form. Returns None when faithful, else a reason.

    Upstream fixtures sometimes put a DeviceStatus enum where the API sends 0/1; mashumaro
    coerces the enum but rejects the plain string. Such leaves are rewritten to the coerced form.
    """
    overrides = {}
    for _ in range(len(trace["steps"]) + 1):
        bad = _replay(drv, trace, meta, overrides)
        if bad is None:
            for (i, j), body in overrides.items():
                trace["steps"][i]["calls"][j]["response"] = body
            return None
        i, why = bad
        leaves = meta[i]["leaves"]
        if not any(leaves) or any(k[0] == i for k in overrides):
            return f"step {i}: {why}"
        for conv in CONVERSIONS:
            trial = dict(overrides)
            for j, lv in enumerate(leaves):
                if lv:
                    trial[(i, j)] = core.with_leaves(trace["steps"][i]["calls"][j]["response"], lv, conv)
            again = _replay(drv, trace, meta, trial)
            if again is None or again[0] > i:
                overrides = trial
                break
        else:
            return f"step {i}: {why}"
    return "replay did not converge"
