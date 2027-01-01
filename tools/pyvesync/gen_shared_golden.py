#!/usr/bin/env python3
"""Record golden values for the shared helpers (src/core) from pyvesync.

Usage: python gen_shared_golden.py <pyvesync checkout> <tsvesync root>
Writes test/fixtures/shared/golden.json, read by test/shared/*.test.ts.
"""
import asyncio
import colorsys
import copy
import dataclasses
import datetime as dt
import enum
import inspect
import itertools
import json
import logging
import math
import random
import re
import subprocess
import sys
import tomllib
import types
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

checkout = Path(sys.argv[1]).resolve()
root = Path(sys.argv[2]).resolve()
sys.path.insert(0, str(checkout / 'src' / 'tests'))
sys.path.insert(0, str(checkout / 'src'))
logging.disable(logging.CRITICAL)

from mashumaro import field_options  # noqa: E402

import call_json  # noqa: E402
from pyvesync import VeSync, auth, const, device_map, vesync  # noqa: E402
from pyvesync.base_devices import vesyncbasedevice as base  # noqa: E402
from pyvesync.models import base_models, bypass_models  # noqa: E402
from pyvesync.models.vesync_models import ResponseDeviceDetailsModel  # noqa: E402
from pyvesync.utils import device_mixins as mixins  # noqa: E402
from pyvesync.utils import errors, helpers  # noqa: E402
from pyvesync.utils.colors import HSV, RGB, Color, RGBNightlightColor  # noqa: E402
from pyvesync.utils.helpers import Converters, Helpers, Timer, Validators  # noqa: E402
from pyvesync.utils.logs import LibraryLogger  # noqa: E402

from families import LOOKUP_ORDER as FAMILIES, check_families  # noqa: E402

check_families(device_map)

NOW = 1798804800  # 2027-01-01T12:00:00Z
LOG = logging.getLogger('golden')
rng = random.Random(20270101)


# --------------------------------------------------------------------------- plumbing

class Clock:
    now = float(NOW)


class FrozenDatetime(dt.datetime):
    @classmethod
    def now(cls, tz=None):
        return dt.datetime.fromtimestamp(Clock.now, tz)


helpers.time = types.SimpleNamespace(time=lambda: Clock.now)
base_models.time = lambda: Clock.now
base.dt = FrozenDatetime


def camel(name):
    head, *rest = name.split('_')
    return head + ''.join(p[:1].upper() + p[1:] for p in rest)


def plain(v, convert=False):
    if isinstance(v, enum.Enum):
        return v.value
    if dataclasses.is_dataclass(v) and not isinstance(v, type):
        return {(camel(f.name) if convert else f.name): plain(getattr(v, f.name), convert)
                for f in dataclasses.fields(v) if f.name != 'module'}
    if isinstance(v, Mapping):
        return {str(plain(k)): plain(x, convert) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [plain(x, convert) for x in v]
    if isinstance(v, (set, frozenset)):
        return sorted(plain(x, convert) for x in v)
    if isinstance(v, float):
        if not math.isfinite(v):
            raise ValueError(f'non-finite value {v}')
        return 0.0 if v == 0 else v
    if v is None or isinstance(v, (str, int, bool)):
        return v
    raise TypeError(f'Cannot serialize {v!r}')


def attempt(fn, *args):
    try:
        return plain(fn(*args))
    except (ValueError, TypeError, OverflowError):
        return None


def info(i):
    return {'name': i.name, 'errorType': plain(i.error_type), 'message': i.message,
            'criticalError': i.critical_error, 'operationalError': i.operational_error,
            'deviceOnline': i.device_online, 'code': i.code}


# --------------------------------------------------------------------------- models

@dataclass
class Inner(base_models.ResponseBaseModel):
    a: int
    b: str | None = None


@dataclass
class Model(base_models.ResponseBaseModel):
    count: int
    ratio: float
    label: str
    flag: bool
    maybe: int | None
    aliased: int = field(metadata=field_options(alias='wireName'))
    anything: Any = field(metadata=field_options(alias='anyThing'))
    extra: dict = field(default_factory=dict)
    items: list = field(default_factory=list)
    numbers: list[int] = field(default_factory=list)
    inner: Inner | None = None
    inners: list[Inner] = field(default_factory=list)
    level: int = 3
    mode: str = 'auto'
    enabled: bool = True
    note: str | None = None
    other: int | None = field(default=None, metadata=field_options(alias='otherName'))


@dataclass
class Status(base_models.ResponseBaseModel):
    powerSwitch: int
    level: int | None = None


def parse(model, data):
    try:
        return plain(model.from_dict(copy.deepcopy(data)))
    except Exception:
        return None


# --------------------------------------------------------------------------- util

def gen_round():
    cases = []

    def add(v, d):
        cases.append([v, d, plain(float(round(v, d)))])

    fixed = [0, 0.5, 1.5, 2.5, 3.5, -0.5, -1.5, -2.5, -3.5, 0.49999999999999994, 0.5000000000000001,
             1.4999999999999998, 2.5000000000000004, 127.5, 128.5, 254.5, 1e10 + 0.5, 1e11 + 1.5,
             4503599627370495.5, 4503599627370497, 1e15, 123456789012.5, 1e-10, -1e-10, 5e-324, -0.2]
    for v in fixed:
        add(v, 0)
    for v, d in [(2.675, 2), (1.005, 2), (0.125, 2), (0.375, 2), (-0.125, 2), (-0.375, 2), (0.625, 2),
                 (2.5, 1), (0.25, 1), (0.35, 1), (0.45, 1), (1.45, 1), (8.345, 2), (10.235, 2), (1.115, 2),
                 (5.015, 2), (0.285, 2), (4.35, 1), (1.25, 1), (-1.25, 1), (0.03125, 4), (0.09375, 4),
                 (1.00005, 4), (2.00015, 4), (123.456789, 4), (-123.45675, 4), (0.00005, 4), (0.00015, 4),
                 (99.995, 2), (9.9999, 2), (0.99999, 3), (-0.001, 2), (1e-7, 6), (1.5e-7, 6), (2.5e-6, 6),
                 (3.141592653589793, 6), (1234567.891234, 4), (65.79, 0), (0.1 + 0.2, 2), (359.999, 2),
                 (16.666666666666668, 2), (1e9 + 0.125, 2)]:
        add(v, d)
    for d in range(0, 7):
        scale = 10 ** d
        for _ in range(15):
            add(rng.uniform(-1000, 1000), d)
            k = rng.randint(-100000, 100000)
            tie = (k + 0.5) / scale
            add(tie, d)
            add(math.nextafter(tie, math.inf), d)
            add(math.nextafter(tie, -math.inf), d)
            add(float(f'{k}5e-{d + 1}'), d)
    # Values shaped like the ones pyvesync rounds.
    for _ in range(60):
        add(rng.random() * 255, 0)
        add(rng.random() * 360, 2)
        add(sum(rng.randint(0, 5000) / 1000 for _ in range(7)), 4)
        add(rng.randint(0, 10 ** 7) / 8192, 2)
    return cases


NUMERIC = [0, 1, -1, 42, 3.7, -3.7, 0.5, -0.5, 1e6, 123456789012, True, False, None,
           '0', '7', '-7', '+7', '007', ' 12 ', '\t5\n', '3.5', '-3.5', '.5', '-.5', '+.5', '5.', '1e3', '1E3',
           '1.5e-2', '2E+2', '', ' ', 'abc', '12abc', '0x10', '0b11', '1,000', '1 2', '--1', '+-1', '.', 'e3',
           '1e', '1.2.3', [], [1], {}, {'a': 1}]


def gen_util():
    ranges = [None, -1, -0.01, 0, 0.5, 50, 99.99, 100, 100.01, 255, 255.5, 256, 360, 360.1, '0', '50', '100',
              '100.5', ' 20 ', 'abc', '', True, False, [], {}]
    triples = [[0, 0, 0], [255, 255, 255], [360, 100, 100], [361, 50, 50], [180, 101, 50], [180, 50, -1],
               [256, 0, 0], [0, 256, 0], [0, 0, 256], [-1, 0, 0], [None, 1, 1], [1, None, 1], [1, 1, None],
               ['10', '20', '30'], ['x', 1, 1], [12.5, 99.5, 0.5]]
    levels = [1, 2, 3, 4]
    table = {'auto': 'autoPro', 'sleep': 'sleep', 'manual': 'manual', 'alias': 'manual'}
    model_ok = {'count': 1, 'ratio': 0.5, 'label': 'x', 'flag': True, 'maybe': 2, 'wireName': 9, 'anyThing': {'k': [1]}}
    model_cases = [
        model_ok,
        {**model_ok, 'count': '4', 'ratio': '2.5', 'label': 12, 'flag': 0, 'maybe': None, 'wireName': 3.9, 'anyThing': None},
        {**model_ok, 'extra': {'a': 1}, 'items': [1, 'a'], 'numbers': [1, '2', 3.5], 'inner': {'a': '1', 'b': 'z'},
         'inners': [{'a': 1}, {'a': 2, 'b': 3}], 'level': 8, 'mode': 'sleep', 'enabled': False, 'note': 'n',
         'otherName': 5, 'unknownKey': 1},
        {**model_ok, 'inner': None, 'note': None, 'otherName': None, 'flag': None},
        {**model_ok, 'flag': 'false', 'enabled': []},
        {**model_ok, 'count': None}, {**model_ok, 'count': 'many'}, {**model_ok, 'ratio': None},
        {**model_ok, 'ratio': 'x'}, {**model_ok, 'maybe': 'x'}, {**model_ok, 'extra': []}, {**model_ok, 'extra': None},
        {**model_ok, 'items': None}, {**model_ok, 'items': 5}, {**model_ok, 'numbers': [1, 'x']},
        {**model_ok, 'numbers': None}, {**model_ok, 'inner': {}}, {**model_ok, 'inner': 5},
        {**model_ok, 'inners': [{'a': 1}, {'b': 'x'}]}, {**model_ok, 'level': None}, {**model_ok, 'level': 'x'},
        {**{k: v for k, v in model_ok.items() if k != 'wireName'}, 'aliased': 9},
        *[{k: v for k, v in model_ok.items() if k != drop} for drop in model_ok],
    ]

    def one(t, v):
        cls = dataclass(type('One', (base_models.ResponseBaseModel,), {'__annotations__': {'v': t}}))
        r = parse(cls, {'v': v})
        return [v, r is not None, r['v'] if r else None]

    scalars = [None, 0, 1, 2, -1, 3.7, -3.7, '5', ' 5 ', '+5', '5.5', '1e2', '', 'abc', 'true', 'false', '0',
               True, False, [], {}, [1], {'a': 1}]
    coerce = {
        'int': [one(int, v) for v in scalars],
        'float': [one(float, v) for v in scalars],
        'bool': [one(bool, v) for v in scalars],
        'any': [one(Any, v) for v in scalars],
        # mashumaro turns null, lists and dicts into their Python repr; tsvesync rejects them on purpose.
        'str': [one(str, v) for v in scalars if isinstance(v, (str, int, float))],
        'dict': [one(dict, v) for v in scalars],
        # mashumaro iterates strings and dicts for list fields; tsvesync rejects them on purpose.
        'list': [one(list, v) for v in scalars if not isinstance(v, (str, dict))],
        'listOfInt': [one(list[int], v) for v in [None, 0, [], [1, 2], ['3', 4.5, True], [1, None], ['x'], [[1]]]],
        'inner': [one(Inner, v) for v in [None, 0, 'x', [], {}, {'a': 1}, {'a': '2', 'b': 'c'}, {'a': None}]],
    }
    return {
        'md5': [[s, Helpers.hash_password(s)] for s in ['', 'PASSWORD', 'abc', 'pässwörd', '密码🔑', ' spaced ']],
        'toInt': [[v, attempt(int, v)] for v in NUMERIC],
        'toFloat': [[v, attempt(float, v)] for v in NUMERIC],
        'truthy': [[v, bool(v)] for v in [None, True, False, 0, 1, -1, 0.5, '', '0', 'false', ' ', [], [0], [[]],
                                           {}, {'a': 0}, {'a': None}]],
        'round': gen_round(),
        'inRange': [[v, lo, hi, Validators.validate_range(v, lo, hi)]
                    for v in ranges for lo, hi in [(0, 100), (30, 80), (-10, 10)]],
        'isPercent': [[v, Validators.validate_zero_to_hundred(v)] for v in ranges],
        'isValidHsv': [[t, Validators.validate_hsv(*t)] for t in triples],
        'isValidRgb': [[t, Validators.validate_rgb(*t)] for t in triples],
        'kelvinToPercent': [[k, Converters.color_temp_kelvin_to_pct(k)]
                            for k in [2000, 2699, 2700, 2701, 2737, 2738, 3000, 4000, 4600, 5000, 6499, 6500, 7000,
                                      *range(2700, 6501, 190)]],
        'percentToKelvin': [[p, Converters.color_temp_pct_to_kelvin(p)] for p in [-10, *range(0, 101), 110, 33.3]],
        'bumpLevel': [[lv, levels, Helpers.bump_level(lv, levels)] for lv in [None, 0, 1, 2, 3, 4, 5]]
        + [[1, [1], Helpers.bump_level(1, [1])],
           ['low', ['low', 'high'], Helpers.bump_level('low', ['low', 'high'])],
           ['high', ['low', 'high'], Helpers.bump_level('high', ['low', 'high'])]],
        'keyForValue': [[table, v, d, Helpers.get_key(table, v, d)]
                        for v in ['autoPro', 'sleep', 'manual', 'auto', 'nope'] for d in [None, 'auto']],
        'calculateHex': [[h, Helpers.calculate_hex(h)] for h in
                         ['78000:78000', '1000:1000', '0:0', 'ff:FF', '1:0', 'abc:123', '0x10:0x20', '2000:1',
                          'fffff:eeeee', ' 10 : 20 ', '10:20:30']],
        'coerce': coerce,
        'model': [[c, parse(Model, c)] for c in model_cases],
    }


# --------------------------------------------------------------------------- const

def gen_const():
    skip = {'MOBILE_ID', 'TERMINAL_ID', 'API_BASE_URL', 'API_TIMEOUT', 'USER_AGENT'}
    constants = {n: plain(v) for n, v in vars(const).items()
                 if n.isupper() and n not in skip and not n.startswith('_') and not isinstance(v, type)}
    constants['BYPASS_V1_PATH'] = mixins.BYPASS_V1_PATH
    constants['BYPASS_V2_PATH'] = mixins.BYPASS_V2_BASE
    constants['CLIENT_VERSION'] = const.BYPASS_APP_V
    paths = set(re.findall(r"'(/(?:user|cloud)/[^']+)'", inspect.getsource(auth) + inspect.getsource(vesync)))
    constants['LOGIN_PATH'] = next(p for p in paths if 'loginByAuthorizeCode' in p)
    constants['DEVICE_LIST_PATH'] = next(p for p in paths if p.endswith('/devices'))
    constants['FIRMWARE_PATH'] = next(p for p in paths if 'Firmware' in p)

    enums = {}
    for name, obj in vars(const).items():
        if isinstance(obj, type) and issubclass(obj, enum.Enum) and obj.__module__ == const.__name__ and obj.__members__:
            enums[name] = {k: m.value for k, m in obj.__members__.items()}

    def region(cc):
        return VeSync('u@example.com', 'pw', country_code=cc).current_region

    ints = [None, -1000, -999, -998, -2, -1, 0, 1, 2, 3, 4, 5, 100]
    temps = [-40, -18, 0, 20, 21.5, 32, 36.6, 37, 72, 98.6, 100, 180, 212, 350, 450]
    units = list(const.TemperatureUnits)
    aq = ['excellent', 'very good', 'Very Good', 'good', 'GOOD', 'moderate', 'fine', 'FINE', 'poor', 'bad', 'Bad',
          'unknown', 'unrecognized', '', ' good', 'verygood', 'constructor', 'toString', '__proto__', None, 1, 2.5, True]
    return {
        'constants': constants,
        'enums': enums,
        'terminalIdPattern': f'^{const.TERMINAL_ID[0]}[0-9a-f]{{{len(const.TERMINAL_ID) - 1}}}$',
        'regionForCountry': [[c, region(c)] for c in
                             ['US', 'CA', 'MX', 'JP', 'us', 'ca', 'Mx', 'jp', 'DE', 'de', 'GB', 'FR', 'AU', 'KR',
                              'CN', 'IN', 'BR', 'EU', 'XX']],
        'isOnStatus': [[s.value, bool(s)] for s in const.DeviceStatus],
        'statusToInt': [[s.value, int(s)] for s in const.DeviceStatus],
        'statusFromInt': [[v, plain(const.DeviceStatus.from_int(v))] for v in ints],
        'statusFromBool': [[v, plain(const.DeviceStatus.from_bool(v))] for v in
                           [True, False, None, 1, 0, 'true', 'false', 'True', 'TRUE', 'on', '1', '', [], {}]],
        'isNightlightOn': [[m.value, bool(m)] for m in const.NightlightModes],
        'airQualityFromString': [[v, int(const.AirQualityLevel.from_string(v))] for v in aq],
        'airQualityFromInt': [[v, int(const.AirQualityLevel.from_int(v))] for v in [*ints, 1.5, '1', 'good']],
        'airQualityLabel': [[int(m), str(m)] for m in const.AirQualityLevel],
        'dryingModeFromInt': [[v, plain(const.DryingModes.from_int(v))] for v in [*ints, 0.5, '1']],
        'dryingModeToInt': [[m.value, int(m)] for m in const.DryingModes],
        'parseTemperatureUnit': [[v, attempt(const.TemperatureUnits.from_string, v)] for v in
                                 ['c', 'C', 'celsius', 'Celcius', ' C ', '\tf', 'f', 'F', 'fahrenheit', 'Farenheit',
                                  'kelvin', 'k', '', '  ', '°C', None, 1, True]],
        'toCelsius': [[t, u.value, const.TemperatureUnits.to_celsius(t, u)] for t in temps for u in units],
        'toFahrenheit': [[t, u.value, const.TemperatureUnits.to_fahrenheit(t, u)] for t in temps for u in units],
    }


# --------------------------------------------------------------------------- errors

def gen_errors():
    get = errors.ErrorCodes.get_error_info
    table = {k: info(v) for k, v in errors.ErrorCodes.errors.items()}

    # Each lookup names the table entry it resolved to; the table holds the full record.
    by_record = {}
    for k, v in table.items():
        by_record.setdefault(json.dumps(v), k)
    lookups = []
    for k in errors.ErrorCodes.errors:
        n = int(k)
        sign = -1 if n < 0 else 1
        for c in (n, k, n + sign, n + 999 * sign, n - sign, n + 1000 * sign, -n):
            i = get(c)
            hit = by_record[json.dumps({**info(i), 'code': None})]
            lookups.append([c, hit, i.code, errors.ErrorCodes.is_critical(c)])

    odd = [0, '0', None, '', ' ', 'abc', '1.5', '0x10', [], {}, [1], 1, -1, 500, 999, -999, 1000, -1000, 12, 11.9,
           -11300000.5, ' 11', '+11', '011', ' -11300027 ', '+11910123', '00', True, False, 0.5,
           'constructor', 'toString', '__proto__', 'hasOwnProperty', 11923000, -11000129, -11261022, 4001004,
           -999999999, 10 ** 12]
    edge = [[c, m, info(get(c, m))] for c, m in [*((c, None) for c in odd), *((c, 'detail') for c in odd[::4])]]
    edge += [[c, m, info(get(c, m))] for c in (0, -11300000, 11005000, -11300123) for m in ('', 'msg', 'a - b')]

    off, dev, crit = -11300000, 11017000, 11005000
    responses = [
        {}, {'msg': 'nothing'}, {'code': 0}, {'code': '0', 'msg': 'ok'}, {'code': 0, 'msg': 'ok', 'result': None},
        {'code': 0, 'result': {}}, {'code': 0, 'result': []}, {'code': 0, 'result': 'text'},
        {'code': off}, {'code': off, 'msg': 'device offline'}, {'code': off, 'msg': ''}, {'code': off, 'msg': None},
        {'code': str(off), 'msg': 'str'}, {'code': None, 'msg': None}, {'code': 'abc', 'msg': 'oops'},
        {'code': off, 'result': {'code': dev, 'msg': 'ignored'}},
        {'code': 0, 'msg': 'outer', 'result': {'code': 0, 'result': {}}},
        {'code': 0, 'msg': 'outer', 'result': {'code': dev}},
        {'code': 0, 'result': {'code': dev, 'msg': 'inner'}},
        {'code': 0, 'result': {'code': dev, 'msg': '', 'result': {'msg': 'deeper'}}},
        {'code': 0, 'result': {'code': dev, 'msg': None, 'result': {'msg': 'deeper'}}},
        {'code': 0, 'result': {'code': dev, 'result': {'msg': 'deeper'}}},
        {'code': 0, 'result': {'code': dev, 'msg': 'own', 'result': {'msg': 'deeper'}}},
        {'code': 0, 'result': {'code': dev, 'result': None}},
        {'code': 0, 'result': {'code': dev, 'result': [{'msg': 'list'}]}},
        {'code': 0, 'result': {'code': dev, 'result': {}}},
        {'code': '0', 'result': {'code': dev}},
        {'result': {'code': dev}},
        {'error': 4041004}, {'error': 0}, {'error': 'text'}, {'error': {'code': dev}}, {'error': True},
        {'error': False}, {'error_code': dev}, {'errorCode': crit},
        *[{'code': 0, 'result': {'code': 0, 'result': {k: crit}}} for k in ('error', 'code', 'error_code', 'errorCode')],
        *[{'code': 0, 'result': {k: v}} for k in ('error', 'code', 'error_code', 'errorCode')
          for v in (0, str(dev), None, [dev])],
        {'code': 0, 'result': {'device_error_code': crit, 'errorCodes': [crit], 'Code': crit}},
        # The last code found wins; keys are searched in the order error, code, error_code, errorCode.
        {'code': 0, 'result': {'errorCode': crit, 'error': dev}},
        {'code': 0, 'result': {'error_code': crit, 'code': dev}},
        {'code': 0, 'result': {'errorCode': crit, 'error_code': dev}},
        {'code': 0, 'error': dev, 'result': {'code': crit}},
        {'code': 0, 'errorCode': crit, 'result': {'code': dev}},
        {'code': 0, 'result': {'code': dev, 'result': {'code': crit}}},
        {'code': 0, 'result': {'result': {'code': crit}, 'code': dev}},
        {'code': 0, 'result': {'a': {'code': dev}, 'b': {'code': crit}}},
        {'code': 0, 'result': {'b': {'code': crit}, 'a': {'code': dev}}},
        {'code': 0, 'result': [{'code': dev}, {'code': crit, 'msg': 'second'}, {'code': 0}]},
        {'code': 0, 'result': [1, None, 'x', {'code': dev}]},
        {'code': 0, 'result': [[{'code': dev}]]},
        {'code': 0, 'result': {'list': [{'inner': [{'errorCode': crit}]}]}},
        {'code': 0, 'result': {'code': 0, 'result': {'statusList': [{'code': 0}, {'errorCode': 11910123}]}}},
    ]

    def raised(i):
        try:
            errors.raise_api_errors(i)
        except errors.VeSyncError as e:
            return [type(e).__name__, str(e)]
        return None

    def exc(cls, arg):
        return [arg, str(cls(arg))]

    challenge = errors.TwoFactorChallenge(biz_token='BIZ', methods=(const.TwoFactorAuthMethod('email'),),
                                          email='u@example.com', account_id='ACC')
    required = errors.VeSyncTwoFactorRequiredError(challenge)
    classes = {n: [b.__name__ for b in c.__mro__[1:] if b.__module__ == errors.__name__]
               for n, c in vars(errors).items()
               if isinstance(c, type) and issubclass(c, errors.VeSyncError)}
    return {
        'types': {k: m.value for k, m in errors.ErrorTypes.__members__.items()},
        'table': table,
        'lookups': lookups,
        'edge': edge,
        'parse': [[r, info(Helpers.parse_error_code(r))] for r in responses],
        'raise': [[int(k), raised(get(k, 'why'))] for k in ['0', *errors.ErrorCodes.errors]],
        'twoFactorReasons': [m.value for m in errors.TwoFactorErrorReason],
        'twoFactor': [[int(k), errors.VeSyncTwoFactorError(get(k)).reason.value]
                      for k in [*errors.ErrorCodes.errors, '-11008129', '-1']],
        'hierarchy': classes,
        'messages': {
            'VeSyncTokenError': [exc(errors.VeSyncTokenError, m) for m in (None, '', '   ', 'expired', ' padded ')],
            'VeSyncAPIResponseError': [exc(errors.VeSyncAPIResponseError, m) for m in (None, 'bad body')],
            'VeSyncAPIStatusCodeError': [exc(errors.VeSyncAPIStatusCodeError, m) for m in (None, '404', '500', 503)],
            'VeSyncRateLimitError': str(errors.VeSyncRateLimitError()),
            'VeSyncTwoFactorRequiredError': str(required),
            'VeSyncServerError': str(errors.VeSyncServerError('down')),
            'VeSyncLoginError': str(errors.VeSyncLoginError('nope')),
        },
    }


# --------------------------------------------------------------------------- logs

def redacted_keys(red):
    """Keys pyvesync redacts, found among the identifiers in its logging code and its model fields."""
    from pyvesync.utils import logs
    found = set(re.findall(r'[A-Za-z_]\w*', inspect.getsource(logs)))
    for name, module in list(sys.modules.items()):
        if name.startswith('pyvesync.models'):
            for obj in vars(module).values():
                if isinstance(obj, type) and dataclasses.is_dataclass(obj):
                    found.update(f.metadata.get('alias') or f.name for f in dataclasses.fields(obj))
    probe = {k: 'secret-value' for k in sorted(found) if re.fullmatch(r'[A-Za-z_]\w*', str(k))}
    return [k for k, v in red(probe).items() if v != 'secret-value']


def gen_logs():
    LibraryLogger.shouldredact = True
    keys = ['token', 'bizToken', 'password', 'email', 'verifiedEmail', 'verifyEmail', 'tk', 'accountId', 'accountID',
            'accountid', 'AccountID', 'authKey', 'authorizeCode', 'otpCode', 'emailCode', 'backupCode',
            'newBackupCode', 'uuid', 'cid', 'CID', 'deviceCid', 'deviceId', 'terminalId', 'nickName', 'nickname',
            'macID', 'TOKEN', 'method', 'deviceName', 'traceId', 'configModule', 'timerID', 'timerId', 'appID',
            'recipeId', 'mfaMethod', 'emailSubscriptions', 'userCountryCode', 'pid', 'msg']

    def red(body):
        return json.loads(LibraryLogger.api_printer(body))

    bodies = [{k: 'secret-value'} for k in keys]
    bodies += [{k: 'secret-value'} for k in redacted_keys(red) if k not in keys]
    bodies += [{'token': ''}, {'token': None}, {'backupCode': 'AB"CD \\ 1234', 'method': 'authBy2fa'},
               {'result': {'list': [{'cid': 'C1', 'uuid': 'U1', 'deviceType': 'Core200S', 'authKey': None}]}},
               {'cidFwInfoList': [{'deviceCid': 'C1', 'deviceName': 'N', 'code': 0}]},
               plain(call_json.LoginResponses.GET_TOKEN_RESPONSE_SUCCESS),
               plain(call_json.LoginResponses.LOGIN_RESPONSE_SUCCESS)]
    out = {'bodies': [[b, red(b)] for b in bodies],
           'values': [[v, LibraryLogger.redact_value(v)] for v in ['user@example.com', None, '', 'x']]}
    LibraryLogger.shouldredact = False
    out['valuesOff'] = [[v, LibraryLogger.redact_value(v)] for v in ['user@example.com', None, '']]
    LibraryLogger.shouldredact = True
    return out


# --------------------------------------------------------------------------- colors

def gen_colors():
    steps = [0, 51, 102, 153, 204, 255]
    rgbs = list(itertools.product(steps, repeat=3))
    rgbs += [tuple(g) for g in RGBNightlightColor.GRADIENT]
    rgbs += [(1, 0, 0), (255, 0, 1), (255, 254, 254), (10, 200, 30), (255, 129, 64), (128, 128, 128), (1, 2, 3),
             (254, 255, 0), (200, 100, 150), (127, 128, 129)]
    rgbs += [tuple(rng.randint(0, 255) for _ in range(3)) for _ in range(150)]
    hsvs = list(itertools.product([0, 1, 30, 59, 60, 61, 90, 120, 150, 179, 180, 210, 240, 270, 300, 330, 359, 360],
                                  [0, 1, 25, 50, 99, 100], [0, 10, 50, 100]))
    hsvs += [(rng.randint(0, 360), rng.randint(0, 100), rng.randint(0, 100)) for _ in range(150)]

    def col(c):
        return None if c is None else c.as_dict()

    odd = [[10.9, 20.5, 30.1], ['10', '20.7', '30'], [0, 0, 0], [255, 255, 255], [360, 100, 100], [256, 0, 0],
           [361, 0, 0], [0, 101, 0], [0, 0, 101], [-1, 0, 0], [None, 0, 0], [0, None, 0], [0, 0, None],
           ['x', 0, 0], ['', 0, 0], [100, 50, 50], [359.99, 99.99, 50.5]]
    unit = [(r / 255, g / 255, b / 255) for r, g, b in rgbs[::6]]
    hunit = [(h / 360, s / 100, v / 100) for h, s, v in hsvs[::9]] + [(1.0, 1.0, 1.0), (0.5, 0.0, 0.3)]
    return {
        'rgbToHsv': [[*t, *Color.rgb_to_hsv(*t).to_tuple()] for t in rgbs],
        'hsvToRgb': [[*t, *Color.hsv_to_rgb(*t).to_tuple()] for t in hsvs],
        'rgbToHsvUnit': [[*t, *colorsys.rgb_to_hsv(*t)] for t in unit],
        'hsvToRgbUnit': [[*t, *colorsys.hsv_to_rgb(*t)] for t in hunit],
        'rgb': [[t, RGB(*t).to_dict()] for t in [(1.9, 2.1, 254.99), (0, 128, 255)]],
        'hsv': [[t, HSV(*t).to_dict()] for t in [(359.9, 50.5, 99.99), (0, 50, 100)]],
        'fromRgb': [[t, col(Color.from_rgb(*t))] for t in [*odd, *map(list, rgbs[::40])]],
        'fromHsv': [[t, col(Color.from_hsv(*t))] for t in [*odd, *map(list, hsvs[::60])]],
        'applyBrightness': [[*t, b, *RGBNightlightColor.apply_brightness_to_rgb(*t, b)]
                            for t in rgbs[::5] for b in (0, 10, 37, 50, 51, 99, 100)],
        'normalize': [[*t, *RGBNightlightColor.normalize_to_full_brightness(*t)] for t in rgbs],
        'gradient': [[*g, round(i * (100.0 / (len(RGBNightlightColor.GRADIENT) - 1)))]
                     for i, g in enumerate(RGBNightlightColor.GRADIENT)],
        'slider': [[*t, RGBNightlightColor.rgb_to_color_slider_location(*t)] for t in rgbs],
    }


# --------------------------------------------------------------------------- timer

def gen_timer():
    def snap(t):
        # Same read order as the TypeScript replay; reading `status` latches 'done'.
        return {'timeRemaining': t.time_remaining, 'running': t.running, 'done': t.done, 'paused': t.paused,
                'status': t.status}

    scenarios = [
        ('countdown', {'timer_duration': 600, 'action': 'off'}, [0, 1, 59, 300, 599, 600, 601, 5000]),
        ('remaining', {'timer_duration': 3600, 'action': 'on', 'id': 7, 'remaining': 120}, [0, 60, 119, 120, 200]),
        ('zero remaining', {'timer_duration': 3600, 'action': 'on', 'remaining': 0}, [0, 10]),
        ('null remaining', {'timer_duration': 90, 'action': 'on', 'remaining': None}, [0, 30]),
        ('fractional clock', {'timer_duration': 10, 'action': 'off'}, [0.25, 0.75, 1.5, 8.75, 9, 9.5, 10]),
        ('pause and resume', {'timer_duration': 100, 'action': 'off'},
         [10, 'pause', 50, 'pause', 500, 'start', 20, 'start', 30, 'pause', 5, 'start', 39, 1, 10]),
        ('end early', {'timer_duration': 100, 'action': 'off'}, [10, 'end', 10, 'start', 'pause', 'end', 'update_ts']),
        ('end while paused', {'timer_duration': 100, 'action': 'off'}, [10, 'pause', 'end', 'start', 10]),
        ('pause after expiry', {'timer_duration': 10, 'action': 'off'}, [('wait', 20), 'pause', 'update_ts', 'start']),
        ('start while active', {'timer_duration': 100, 'action': 'off'}, [10, 'start', 10]),
        ('update_ts restarts', {'timer_duration': 100, 'action': 'off', 'remaining': 80}, [30, 'update_ts', 10]),
        ('update_ts before latch', {'timer_duration': 10, 'action': 'off'}, [('wait', 20), 'update_ts', 5]),
        ('update_ts after latch', {'timer_duration': 10, 'action': 'off'}, [20, 'update_ts', 5]),
        ('update_ts while paused', {'timer_duration': 100, 'action': 'off'}, [10, 'pause', 10, 'update_ts', 'start', 10]),
        ('zero duration', {'timer_duration': 0, 'action': 'off'}, [0, 'pause', 'start']),
    ]
    out = []
    for name, kw, ops in scenarios:
        for offset in ((0, 0.5) if name == 'fractional clock' else (0,)):
            Clock.now = float(NOW) + offset
            start = Clock.now
            t = Timer(**kw)
            steps = []
            for op in ops:
                if isinstance(op, tuple):
                    Clock.now += op[1]
                    steps.append({'op': 'wait', 'now': Clock.now})
                    continue
                if isinstance(op, str):
                    getattr(t, op)()
                    label = camel(op)
                else:
                    Clock.now = start + op if name in ('countdown', 'remaining', 'fractional clock') else Clock.now + op
                    label = 'wait'
                steps.append({'op': label, 'now': Clock.now, 'expect': snap(t)})
            out.append({'name': f'{name} +{offset}' if offset else name, 'now': start,
                        'options': {camel(k): v for k, v in kw.items()}, 'id': t.id, 'steps': steps})
    Clock.now = float(NOW)
    return out


# --------------------------------------------------------------------------- device map

ENTRIES = [m for f in FAMILIES for m in getattr(device_map, f'{f}_modules')]


def entry_id(e):
    return None if e is None else e.setup_entry


def gen_device_map():
    assert len({e.setup_entry for e in ENTRIES}) == len(ENTRIES)
    dev_types = [d for e in ENTRIES for d in e.dev_types]
    modules = [c for e in ENTRIES for c in e.config_modules]
    lookups = []

    def look(d, c=None):
        lookups.append([d, c, entry_id(device_map.get_device_config(d, c))])

    for d in dev_types:
        look(d)
        look(d, 'NOT_A_CONFIG_MODULE')
    for c in modules:
        look('NOT_A_DEVICE_TYPE', c)
        look('', c)
        for d in dev_types[::7] + ['WHOGPLUG', 'BSDOG02']:
            look(d, c)
        look('NOT_A_DEVICE_TYPE', c.lower())

    probes = ['', 'NOT_A_DEVICE_TYPE', 'AG500-CS', 'LAP-C541S-WEU', 'LAP-C542S-WUS', 'LAP-C511S-WEU',
              'LUH-D301S-XXX', 'LUH-O451S-XXX', 'LUH-M101S-XXX', 'CAF-P583S-XXX', 'LAP-V201-XXX', 'LAP-V20-XXX',
              'AP-C301S-XXX', 'C301S-XXX-Y', 'a-b-c', '---', 'LAP--', 'Core', 'core200s', 'ESW15-USA-X']
    for d in dev_types:
        probes.append(d.lower())
        probes.append(d + '-EXTRA')
        if d.count('-') > 1:
            fam = '-'.join(d.split('-')[:-1])
            probes += [fam + '-ZZZ', fam.lower() + '-zzz', fam]
    probes = list(dict.fromkeys(probes))

    typed = []
    for f in FAMILIES:
        fn = getattr(device_map, f'get_{f}')
        mods = getattr(device_map, f'{f}_modules')
        ptype = plain(mods[0].product_type)
        own = [d for m in mods for d in m.dev_types]
        cands = own + ['-'.join(d.split('-')[:-1]) + '-ZZZ' for d in own if d.count('-') > 1]
        cands += [d for d in dev_types[::9] if d not in own] + ['NOT_A_DEVICE_TYPE', '']
        typed += [[ptype, d, entry_id(fn(d))] for d in dict.fromkeys(cands)]

    return {
        'entries': [plain(e, True) for e in ENTRIES],
        'lookups': lookups,
        'fallback': [[d, entry_id(device_map.get_device_config(d))] for d in probes],
        'typed': typed,
    }


# --------------------------------------------------------------------------- base device

MANAGER = {'token': 'sample_tk', 'accountId': 'sample_id', 'countryCode': 'DE', 'currentRegion': 'EU',
           'timeZone': 'Europe/Berlin', 'terminalId': '2terminal', 'phoneBrand': const.PHONE_BRAND}
RAW = {'deviceRegion': 'EU', 'isOwner': True, 'deviceName': 'Golden Device', 'cid': 'GOLD-CID',
       'connectionType': 'wifi', 'deviceType': 'Core300S', 'type': 'wifi-air', 'configModule': 'GOLD-CM',
       'uuid': 'GOLD-UUID', 'macID': 'AA:BB:CC:DD:EE:FF', 'mode': 'auto', 'deviceImg': 'http://img',
       'speed': 'low', 'currentFirmVersion': '1.0.0', 'subDeviceType': 'sub', 'subDeviceNo': 2,
       'deviceStatus': 'on', 'connectionStatus': 'online',
       'extension': {'airQuality': 5, 'airQualityLevel': 1, 'mode': 'auto', 'fanSpeedLevel': '2'}}
MINIMAL = {k: RAW[k] for k in ('deviceRegion', 'isOwner', 'deviceName', 'cid', 'connectionType', 'deviceType',
                               'type', 'configModule')}


class FakeState(base.DeviceState):
    def __init__(self, device, details, feature_map):
        super().__init__(device, details, feature_map)
        self.level = 3
        self._hidden = 'x'

    @property
    def doubled(self):
        return self.level * 2

    def helper(self):
        return 1


class Fake(base.VeSyncBaseToggleDevice):
    def __init__(self, details, manager, feature_map):
        super().__init__(details, manager, feature_map)
        self.state = FakeState(self, details, feature_map)
        self.toggles = []
        self.reads = 0

    async def get_details(self):
        self.reads += 1

    async def toggle_switch(self, toggle=None):
        self.toggles.append(toggle)
        return True


class FakeV2(mixins.BypassV2Mixin, Fake):
    pass


class FakeV1(mixins.BypassV1Mixin, Fake):
    pass


def make_manager():
    m = VeSync('u@example.com', 'pw', time_zone=MANAGER['timeZone'])
    m.set_credentials(MANAGER['token'], MANAGER['accountId'], MANAGER['countryCode'], MANAGER['currentRegion'])
    return m


def scrub(body):
    return {k: (MANAGER['terminalId'] if k == 'terminalId' else v) for k, v in body.items()}


def gen_base():
    m = make_manager()
    cfg = device_map.get_device_config(RAW['deviceType'])
    calls = []
    reply = {'code': 0, 'msg': 'ok', 'result': {'code': 0, 'result': {}}}

    async def send(_self, api, method, req, headers):
        calls.append({'path': api, 'method': method, 'body': plain(req), 'headers': dict(headers or {})})
        return copy.deepcopy(reply), 200

    VeSync._send_api_request = send
    def fake(cls=Fake, raw=RAW):
        Helpers.get_device_attributes.cache_clear()
        Helpers.get_defaultvalues_attributes.cache_clear()
        return cls(ResponseDeviceDetailsModel.from_dict(copy.deepcopy(raw)), m, cfg)

    # ---- details
    def details(raw):
        d = plain(ResponseDeviceDetailsModel.from_dict(copy.deepcopy(raw)))
        d.pop('subDeviceList')
        d.pop('productType')
        return d

    detail_cases = {
        'full': RAW, 'minimal': MINIMAL,
        'cid from uuid': {**RAW, 'cid': None},
        'missing cid from uuid': {k: v for k, v in RAW.items() if k != 'cid'},
        'cid from mac': {**RAW, 'cid': None, 'uuid': None},
        'cid from wifiMac': {**MINIMAL, 'cid': None, 'deviceProp': {'wifiMac': '11:22:33:44:55:66'}},
        'prop on': {**RAW, 'deviceStatus': 'off', 'connectionStatus': 'offline',
                    'deviceProp': {'powerSwitch': 1, 'connectionStatus': 'online', 'wifiMac': 'W'}},
        'prop off': {**RAW, 'deviceProp': {'powerSwitch': 0, 'connectionStatus': 'offline'}},
        'prop other': {**RAW, 'deviceProp': {'powerSwitch': 2}},
        'prop nulls': {**RAW, 'deviceProp': {'powerSwitch': None, 'connectionStatus': None, 'wifiMac': None}},
        'prop empty': {**MINIMAL, 'deviceProp': {}},
        'prop null': {**RAW, 'deviceProp': None},
        'sub device string': {**RAW, 'subDeviceNo': '3'},
        'sub device zero': {**RAW, 'subDeviceNo': 0},
        'numeric strings': {**RAW, 'speed': 2, 'currentFirmVersion': 5, 'subDeviceType': 1},
        'not owner': {**RAW, 'isOwner': False},
        'null optionals': {**RAW, 'uuid': None, 'speed': None, 'currentFirmVersion': None, 'subDeviceType': None,
                           'subDeviceNo': None, 'extension': None},
    }
    detail_out = [[n, r, details(r)] for n, r in detail_cases.items()]
    for n, r in vars(call_json.DeviceList).items():
        if n.startswith('LIST_CONF_'):
            # Fill what pyvesync requires and drop nulls it would turn into the text 'None'.
            raw = {'deviceRegion': 'US', 'isOwner': True, **{k: v for k, v in r.items() if v is not None}}
            detail_out.append([n, raw, details(raw)])

    # ---- identity
    d = fake()
    attrs = {camel(a): plain(getattr(d, a)) for a in
             ['enabled', 'device_name', 'device_image', 'cid', 'connection_type', 'device_type', 'type', 'uuid',
              'config_module', 'mac_id', 'current_firm_version', 'latest_firm_version', 'device_region', 'pid',
              'sub_device_no', 'product_type', 'features', 'last_response']}
    states = []
    for ds, cs in [('on', 'online'), ('off', 'offline'), ('', ''), ('running', 'unknown')]:
        s = fake(raw={**RAW, 'deviceStatus': ds, 'connectionStatus': cs}).state
        states.append([ds, cs, {'deviceStatus': plain(s.device_status), 'connectionStatus': plain(s.connection_status),
                                'lastUpdateTs': s.last_update_ts, 'activeTime': s.active_time, 'timer': s.timer}])
    is_on = []
    for s in const.DeviceStatus:
        d.state.device_status = s
        is_on.append([s.value, d.is_on])
    is_online = [[s.value, bool(s)] for s in const.ConnectionStatus]
    firmware = []
    for cur, latest in [('1.0', '1.0'), ('1.0', '1.1'), (None, None), (None, '1.1')]:
        d.current_firm_version, d.latest_firm_version = cur, latest
        firmware.append([cur, latest, d.firmware_update])

    d = fake()
    asyncio.run(d.turn_on())
    asyncio.run(d.turn_off())
    asyncio.run(d.update())
    defaults = {'toggles': d.toggles, 'reads': d.reads, 'setTimer': asyncio.run(d.set_timer(60)),
                'getTimer': asyncio.run(d.get_timer()), 'clearTimer': asyncio.run(d.clear_timer())}

    # ---- serialization
    def ser(obj):
        j = json.loads(obj)
        names = {'subdevice_no': 'subDeviceNo', 'features:': 'features'}
        return {names.get(k, camel(k)): v for k, v in j.items()}

    d = fake()
    d.state.update_ts()
    serial = {'plain': ser(d.to_json(state=False)), 'redacted': ser(d.to_json(state=False, redact=True)),
              'state': {camel(k): plain(v) for k, v in d.state.to_dict().items() if k != 'features'}}

    # ---- requests
    def resolve(dev, keys):
        keys = tuple(keys)
        Helpers.get_device_attributes.cache_clear()
        body = dict(Helpers.get_defaultvalues_attributes(keys))
        body.update(Helpers.get_manager_attributes(m, keys))
        if dev is not None:
            body.update(Helpers.get_device_attributes(dev, keys))
        return scrub(plain(body))

    mkeys = ['token', 'accountID', 'timeZone', 'homeTimeZone', 'userCountryCode', 'countryCode', 'currentRegion',
             'userType', 'appVersion', 'clientType', 'appId', 'phoneBrand', 'phoneOS', 'deviceRegion',
             'acceptLanguage', 'terminalId', 'debugMode', 'traceId', 'noSuchKey']
    dkeys = ['cid', 'deviceId', 'configModule', 'configModel', 'uuid', 'deviceRegion', 'subDeviceNo', 'macId',
             'token', 'timeZone', 'noSuchKey']
    bulb = m.devices._build_device_instance(
        ResponseDeviceDetailsModel.from_dict({**RAW, 'deviceType': 'XYD0001'}), m)
    key_sets = {
        'all': dkeys,
        'energy': ['acceptLanguage', 'accountID', 'appVersion', 'phoneBrand', 'phoneOS', 'timeZone', 'token',
                   'traceId', 'userCountryCode', 'debugMode', 'homeTimeZone', 'uuid'],
        'period': ['acceptLanguage', 'accountID', 'cid', 'configModule', 'debugMode', 'timeZone', 'token',
                   'userCountryCode', 'deviceId', 'configModel'],
        'valceno': list(bulb.request_keys),
    }
    bodies = [[n, k, RAW, resolve(fake(), k)] for n, k in key_sets.items()]
    bodies.append(['minimal', dkeys, MINIMAL, resolve(fake(raw=MINIMAL), dkeys)])
    zero = {**RAW, 'subDeviceNo': 0}
    bodies.append(['sub device zero', dkeys, zero, resolve(fake(raw=zero), dkeys)])
    # Stored as additions to MINIMAL.
    bodies = [[n, k, {f: v for f, v in r.items() if MINIMAL.get(f) != v}, e] for n, k, r, e in bodies]

    v2 = []
    for method, data, opts in [
        ('getStatus', None, {}), ('getStatus', {}, {}), ('setSwitch', {'powerSwitch': 1, 'id': 0}, {}),
        ('setThing', {'keep': None, 'nested': {'a': [1, 2]}}, {}),
        ('getProperty', {}, {'payloadUpdate': {'subDeviceNo': 0}}),
        ('getStatus', {}, {'payloadUpdate': dict(const.BYPASSV2_SUB_DEVICE_PAYLOAD)}),
        ('getStatus', {}, {'payloadUpdate': {'subDeviceNo': None, 'subDeviceType': 'x', 'source': 'other'}}),
        ('getStatus', {'a': 1}, {'method': 'custom', 'endpoint': 'customPath'}),
    ]:
        calls.clear()
        asyncio.run(fake(FakeV2).call_bypassv2_api(method, data, opts.get('method', 'bypassV2'),
                                                   opts.get('endpoint', 'bypassV2'), opts.get('payloadUpdate')))
        v2.append({'method': method, 'data': data, 'opts': opts, 'call': calls[0]})

    v1 = []
    bm = bypass_models
    for model, opts in [
        (bm.RequestBypassV1, {}),
        (bm.RequestBypassV1, {'method': 'deviceDetail', 'endpoint': 'deviceDetail'}),
        (bm.RequestV1ClearTimer, {'method': 'deleteTimer', 'endpoint': 'timer/deleteTimer',
                                  'data': {'timerId': '5', 'status': None}}),
        (bm.RequestV1SetTime, {'method': 'addTimer', 'endpoint': 'timer/addTimer',
                               'data': {'counterTime': '60', 'action': 'off', 'switchNo': 0}}),
        (bm.RequestV1GetTimer, {'data': {'switchNo': '1'}}),
    ]:
        calls.clear()
        asyncio.run(fake(FakeV1).call_bypassv1_api(model, opts.get('data'), opts.get('method', 'bypass'),
                                                   opts.get('endpoint', 'bypass')))
        v1.append({'opts': opts, 'call': calls[0]})

    # ---- responses
    def outcome(dev, result):
        return {'ok': result is not None, 'connectionStatus': plain(dev.state.connection_status),
                'lastUpdateTs': dev.state.last_update_ts, 'lastResponse': info(dev.last_response),
                'hasData': dev.last_response.response_data is not None}

    processed = []
    for r in [None, {'code': 0, 'msg': 'ok'}, {}, {'code': 0, 'result': {'code': 0, 'result': {}}},
              {'code': -11300000, 'msg': 'offline'}, {'code': 11}, {'code': 4041004}, {'code': -11302000},
              {'code': 11017000, 'msg': 'no'}, {'code': 123456}, {'code': 'abc'}, {'code': None},
              {'code': 0, 'result': {'code': -11300030, 'result': None}},
              {'code': 0, 'result': {'code': 0, 'result': {'errorCode': 11604000}}},
              {'code': -16906000}, {'error': 4041004}]:
        for start in ('online', 'offline'):
            dev = fake(raw={**RAW, 'connectionStatus': start})
            processed.append({'start': start, 'response': r,
                              'expect': outcome(dev, Helpers.process_dev_response(LOG, 'getDetails', dev, r))})

    good = {'powerSwitch': 1, 'level': '2'}
    v2_cases = [None, {'code': -11300000}, {'code': 0}, {'code': 0, 'result': None}, {'code': 0, 'result': []},
                {'code': 0, 'result': 'x'}, {'code': 0, 'result': {}}, {'code': 0, 'result': {'code': 0}},
                {'code': 0, 'result': {'result': good}}, {'code': 0, 'result': {'code': 0, 'result': good}},
                {'code': 0, 'result': {'code': '0', 'result': good}},
                {'code': 0, 'result': {'code': '5', 'result': good}},
                {'code': 0, 'result': {'code': 'x', 'result': good}},
                {'code': 0, 'result': {'code': None, 'result': good}},
                {'code': 0, 'result': {'code': 11017000, 'result': good}},
                {'code': 0, 'result': {'code': 0, 'result': None}}, {'code': 0, 'result': {'code': 0, 'result': []}},
                {'code': 0, 'result': {'code': 0, 'result': 'x'}}, {'code': 0, 'result': {'code': 0, 'result': {}}},
                {'code': 0, 'result': {'code': 0, 'result': {'powerSwitch': 'x'}}},
                {'result': {'code': 0, 'result': {'powerSwitch': 0}}}]
    v1_cases = [None, {'code': -11300000, 'result': good}, {'code': 0}, {'code': 0, 'result': None},
                {'code': 0, 'result': good}, {'code': 0, 'result': {}}, {'code': 0, 'result': {'level': 1}},
                {'code': 0, 'result': {'powerSwitch': 1, 'errorCode': 5}}, {'result': {'powerSwitch': 0}}]

    def parsed(fn, r):
        try:
            return plain(fn(fake(), LOG, 'getDetails', copy.deepcopy(r), Status))
        except ValueError:
            return None

    return {
        'manager': MANAGER, 'raw': RAW, 'minimal': MINIMAL, 'details': detail_out, 'attrs': attrs,
        'states': states, 'isOn': is_on, 'isOnline': is_online, 'firmware': firmware, 'defaults': defaults,
        'serial': serial,
        'bypassHeaders': Helpers.req_header_bypass(), 'legacyHeaders': Helpers.req_legacy_headers(m),
        'v2Keys': [f.name for f in dataclasses.fields(bm.RequestBypassV2) if f.name != 'payload'],
        'v1Keys': [f.name for f in dataclasses.fields(bm.RequestBypassV1)],
        'managerAttributes': {'keys': mkeys, 'expect': resolve(None, mkeys)},
        'requestBodies': bodies, 'v2': v2, 'v1': v1, 'processed': processed,
        'v2Model': [[r, parsed(mixins.process_bypassv2_result, r)] for r in v2_cases],
        'v1Model': [[r, parsed(mixins.process_bypassv1_result, r)] for r in v1_cases],
    }


# --------------------------------------------------------------------------- factory

def gen_factory():
    m = make_manager()
    out = []

    def build(raw):
        raw = plain(raw)
        dev = m.devices._build_device_instance(ResponseDeviceDetailsModel.from_dict(copy.deepcopy(raw)), m)
        cfg = device_map.get_device_config(raw['deviceType'], raw['configModule'])
        out.append({'raw': raw, 'className': type(dev).__name__ if dev else None,
                    'setupEntry': entry_id(cfg) if dev else None,
                    'productType': plain(dev.product_type) if dev else None})

    for e in ENTRIES:
        raw = call_json.DeviceList.device_list_item(e)
        raw['type'] = raw.get('type') or plain(e.product_line)
        raw['mode'] = ''
        build(raw)
    base_item = {**MINIMAL, 'configModule': 'ConfigModule'}
    build({**base_item, 'deviceType': 'WHOGPLUG', 'configModule': 'WH_WFBO_OTL_S_WHOGPLUG_UN'})
    build({**base_item, 'deviceType': 'BSDOG02', 'configModule': 'BS_WFBO_OTL_BSDOG02_UN'})
    build({**base_item, 'deviceType': 'LAP-C511S-WEU'})
    build({**base_item, 'deviceType': 'AG500-CS', 'configModule': 'WiFiBTOnboardingNotify_Oven_AG500-CS_US'})
    build({**base_item, 'deviceType': 'NOT_A_DEVICE_TYPE'})
    return out


# --------------------------------------------------------------------------- output

def dump(v, depth=0):
    """One line per case keeps the file small and diffs readable."""
    compact = json.dumps(v, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    if len(compact) <= 160 or depth > 3:
        return compact
    if isinstance(v, dict):
        return '{\n' + ',\n'.join(f'{json.dumps(k)}:{dump(x, depth + 1)}' for k, x in v.items()) + '\n}'
    if isinstance(v, list):
        return '[\n' + ',\n'.join(dump(x, depth + 1) for x in v) + '\n]'
    return compact


def main():
    version = tomllib.loads((checkout / 'pyproject.toml').read_text())['project']['version']
    try:
        commit = subprocess.check_output(['git', '-C', str(checkout), 'rev-parse', 'HEAD'], text=True).strip()
    except Exception:
        commit = 'unknown'
    golden = {'pyvesyncVersion': version, 'commit': commit, 'now': NOW, 'util': gen_util(), 'const': gen_const(),
              'errors': gen_errors(), 'logs': gen_logs(), 'colors': gen_colors(), 'timer': gen_timer(),
              'deviceMap': gen_device_map(), 'base': gen_base(), 'factory': gen_factory()}
    out = root / 'test' / 'fixtures' / 'shared' / 'golden.json'
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(dump(plain(golden)) + '\n', encoding='utf-8')
    print(f'pyvesync {version}: wrote {out} ({out.stat().st_size // 1024} KiB)')


main()
