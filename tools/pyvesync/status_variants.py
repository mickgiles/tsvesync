"""Status variants: extra get_details responses per model with varied but valid field values.

Upstream fixtures mostly hold one status per model. Each builder here derives up to two variants from
that status, choosing modes and levels the model supports. Related fields get different values, so a
driver that swaps two of them is caught.
"""

from __future__ import annotations

import copy
import enum
import logging
import math

from pyvesync import const

import trace_core as core

GAP = 120  # seconds between two reads in one trace


def val(v):
    return v.value if isinstance(v, enum.Enum) else v


def fields_of(body):
    """The object holding status fields inside a response envelope."""
    r = body.get("result") if isinstance(body, dict) else None
    if isinstance(r, dict) and isinstance(r.get("result"), dict):
        return r["result"]
    return r if isinstance(r, dict) else body


def like(old, new):
    """`new` in the representation of `old` (bool, 0/1, 'on'/'off', numeric string)."""
    if isinstance(new, bool):
        if isinstance(old, bool) or old is None:
            return new
        if isinstance(old, int):
            return int(new)
        if isinstance(old, str) and old in ("on", "off"):
            return "on" if new else "off"
        return new
    if isinstance(old, str) and isinstance(new, (int, float)):
        return str(new)
    return new


def truth(v):
    return v == "on" if isinstance(v, str) else bool(v)


def put(d, **values):
    """Set the fields that `d` already has."""
    if isinstance(d, dict):
        for k, v in values.items():
            if k in d and v is not None:
                d[k] = like(d[k], v)
    return d


def pick(options, current, n=0):
    """The n-th option that differs from `current`."""
    options = [val(o) for o in (options or [])]
    if not options:
        return current
    others = [o for o in options if o != current] or options
    return others[n % len(others)]


def level(levels, current, frac):
    """A supported level near `frac` of the range, avoiding `current` when possible."""
    levels = sorted(levels or [])
    if not levels:
        return current
    i = min(len(levels) - 1, int(frac * len(levels)))
    if levels[i] == current and len(levels) > 1:
        i = i - 1 if i > 0 else 1
    return levels[i]


def members(name):
    cls = getattr(const, name, None)
    return [m.value for m in cls] if isinstance(cls, type) and issubclass(cls, enum.Enum) else []


def member(name, key, default):
    m = getattr(getattr(const, name, None), key, None)
    return default if m is None else m.value


class Read:
    def __init__(self, body, wait=0):
        self.body, self.wait = body, wait


class Command:
    def __init__(self, method, args=(), body=None):
        self.method, self.args, self.body = method, tuple(args), body


class Ctx:
    def __init__(self, entry, device):
        self.entry, self.dev = entry, device
        self.base = fields_of(entry.details)
        self.classes = [c.__name__ for c in entry.cls.__mro__]

    def isa(self, *names):
        return any(n in self.classes for n in names)

    def cap(self, name, default=None):
        v = getattr(self.dev, name, None)
        return default if v is None else v

    def new(self):
        body = copy.deepcopy(self.entry.details)
        return body, fields_of(body)

    def modes(self):
        """Wire modes, automatic ones first."""
        m = self.cap("modes") or self.cap("mist_modes") or []
        pairs = list(m.items()) if isinstance(m, dict) else [(x, x) for x in m]
        pairs.sort(key=lambda kv: val(kv[0]) not in ("auto", "humidity"))
        return [val(x) for _, x in pairs]


# On/off patterns over the four reads of a model (three in the first variant, one in the second).
# Each flag gets its own, so any two flags differ in at least one read.
PATTERNS = [0b1010, 0b0110, 0b1100, 0b1001, 0b0101, 0b0011, 0b1110, 0b1000, 0b0100, 0b0010, 0b1101, 0b1011,
            0b0111, 0b0001]
READS = ((0, 1, 2), (3,))
TIMERS = (2700, 2700 - GAP, 0, 900)


class Flags:
    """Hands out one pattern per flag present in a status."""

    def __init__(self, read):
        self.read, self.n = read, 0

    def __call__(self, d, *keys):
        if not isinstance(d, dict):
            return
        for k in keys:
            if k in d:
                d[k] = like(d[k], bool(PATTERNS[self.n % len(PATTERNS)] >> (3 - self.read) & 1))
                self.n += 1


def four_reads(c, fill):
    """Two variants built by `fill(d, n, read, flags)`, where n is the variant index."""
    out = []
    for n, reads in enumerate(READS):
        steps = []
        for i, r in enumerate(reads):
            body, d = c.new()
            fill(d, n, r, Flags(r))
            if not any(_same(body, s.body) for s in steps):
                steps.append(Read(body, GAP if i else 0))
        out.append(steps)
    return out


# --------------------------------------------------------------------------- humidifiers


def mist(levels, n):
    """(virtual level, raw level). Nine-level models report a 1-3 band as the raw level."""
    levels = sorted(levels or [1])
    if len(levels) >= 9:
        v = levels[7] if n == 0 else levels[4]
        return v, math.ceil(v / 3)
    v = levels[-1] if n == 0 else levels[0]
    return v, v


def humidifier(c):
    lo, hi = c.cap("target_minmax", (40, 80))
    warm = sorted(c.cap("warm_mist_levels", []))

    def fill(d, n, r, flags):
        a = n == 0
        virtual, raw = mist(c.cap("mist_levels"), n)
        target = min(lo + (15 if a else 25), hi)
        humidity = target + 3 if a else lo - 3
        if "enabled" in d:
            dkey = "indicator_light_switch" if "indicator_light_switch" in d else "display"
            cfg = d.get("configuration")
            put(d, enabled=a, mode=pick(c.modes(), d.get("mode"), n), mist_virtual_level=virtual, mist_level=raw,
                humidity=humidity)
            put(cfg, auto_target_humidity=target)
            flags(d, dkey)
            flags(cfg, dkey, "automatic_stop")
            flags(d, "automatic_stop_reach_target", "water_lacks", "water_tank_lifted", "humidity_high")
            if c.cap("supports_nightlight"):
                d["night_light_brightness"] = 65 if a else 20
            if c.cap("supports_warm_mist") and warm:
                # One upstream fixture spells these keys differently from the device.
                d.pop("warm_mist_level", None)
                d.pop("warm_mist_enabled", None)
                d["warm_level"] = warm[-1] if a else warm[0]
                d["warm_enabled"] = d["warm_level"] > 0
            if c.cap("supports_rgb_nightlight"):
                d["rgbNightLight"] = (
                    {"action": "on", "colorMode": "color", "speed": 0, "brightness": 60, "red": 150, "green": 60,
                     "blue": 90, "colorSliderLocation": 90} if a else
                    {"action": "off", "colorMode": "marquee", "speed": 0, "brightness": 100, "red": 40, "green": 90,
                     "blue": 250, "colorSliderLocation": 70})
            put(d.get("extension"), timer_remain=TIMERS[r], schedule_count=2 if a else 1)
            return
        put(d, powerSwitch=a, workMode=pick(c.modes(), d.get("workMode"), n), virtualLevel=virtual, mistLevel=raw,
            humidity=humidity, targetHumidity=target, scheduleCount=2 if a else 1, timerRemain=TIMERS[r],
            filterLifePercent=42 if a else 17, hepaFilterLifePercent=63 if a else 29, temperature=734 if a else 668,
            autoPreference=3 if a else 2, autoModePreference=3 if a else 2, totalWorkTime=5400 if a else 7200)
        flags(d, "screenSwitch", "screenState", "autoStopSwitch", "autoStopState", "waterLacksState",
              "waterTankLifted", "childLockSwitch", "waterShortageDryingSwitch")
        flags(d.get("dryingMode"), "autoDryingSwitch")
        flags(d.get("nightLight"), "nightLightSwitch")
        flags(d.get("breathingLamp"), "breathingLampSwitch")
        if "warmLevel" in d and warm:
            d["warmLevel"] = warm[-1] if a else warm[0]
            put(d, warmPower=d["warmLevel"] > 0)
        put(d.get("dryingMode"), dryingLevel=2 if a else 1, dryingState=1 if a else 2, dryingRemain=2400 if a else 1500)
        put(d.get("nightLight"), brightness=55 if a else 35, colorTemperature=3000 if a else 2500)
        put(d.get("breathingLamp"), colorTemperature=2700 if a else 3200, timeInterval=6 if a else 8,
            brightnessStart=15 if a else 5, brightnessEnd=80 if a else 70)

    return four_reads(c, fill)


# --------------------------------------------------------------------------- purifiers


def purifier(c):
    levels = c.cap("fan_levels", [])
    prefs = c.cap("auto_preferences", []) or ["default", "efficient", "quiet"]
    auto_types = c.cap("auto_mode_types", [])

    def fill(d, n, r, flags):
        a = n == 0
        run = level(levels, d.get("fanSpeedLevel", d.get("level")), 0.9 if a else 0.4)
        kept = level(levels, run, 0.4 if a else 0.9)
        aq, pm25, pm1, pm10 = (4, 87, 41, 112) if a else (3, 38, 22, 57)
        life = 37 if a else 9

        if c.isa("VeSyncAir131"):
            put(d, deviceStatus=a, activeTime=5400 if a else 0, level=run, levelNew=kept,
                mode=pick(c.modes(), d.get("mode"), n), airQuality="poor" if a else "excellent")
            flags(d, "screenStatus")
            put(d.get("filterLife"), percent=life, useHour=6100 if a else 7000, change=not a)
            return

        if "enabled" in d:
            put(d, enabled=a, mode=pick(c.modes(), d.get("mode"), n), level=run, filter_life=life, air_quality=aq,
                air_quality_value=pm25)
            if c.isa("VeSyncAirRH131"):
                # The fixture sends 'on'/'off' in boolean fields, and any string reads as true.
                for k in ("display", "child_lock"):
                    if k in d:
                        d[k] = truth(d[k])
            else:
                d["levelNew"] = kept
            if "night_light" in d:
                d["night_light"] = pick(c.cap("nightlight_modes"), d["night_light"], n)
            cfg = d.get("configuration")
            flags(cfg, "display")
            flags(d, "display", "child_lock")
            flags(cfg, "display_forever")
            p = cfg.get("auto_preference") if isinstance(cfg, dict) else None
            if isinstance(p, dict):
                put(p, type=pick(prefs, p.get("type"), n), room_size=450 if a else 900)
            put(d.get("extension"), timer_remain=TIMERS[r], schedule_count=1)
            return

        mode = pick(c.modes(), d.get("workMode"), n)
        if auto_types:
            mode = val(auto_types[-1]) if a else pick([m for m in c.modes() if m != "auto"], d.get("workMode"))
        small_voc = (d.get("VOC") or 0) < 10
        put(d, powerSwitch=a, workMode=mode, manualSpeedLevel=kept,
            # 255 is what these purifiers report for a stopped fan.
            fanSpeedLevel=run if a else 255,
            AQLevel=aq, PM25=pm25, PM1=pm1, PM10=pm10, AQPercent=32 if a else 58, AQI=160 if a else 95,
            VOC=(4 if a else 3) if small_voc else (260 if a else 180),
            CO2=1150 if a else 820, NO2=14 if a else 9, humidity=38 if a else 61, temperature=726 if a else 684,
            filterLifePercent=life, filterRemainDay=140 if a else 33, carbonFilterLifePercent=51 if a else 22,
            preFilterLifePercent=64 if a else 48, fanRotateAngle=75 if a else 60, timerRemain=TIMERS[r],
            scheduleCount=1, efficientModeTimeRemain=300 if a else 0)
        flags(d, "screenSwitch", "screenState", "childLockSwitch", "lightDetectionSwitch", "environmentLightState",
              "buzzerSwitch", "filterOpenState", "standbyGuardSwitch", "manualGuardSwitch", "sleepGuardSwitch")
        flags(d.get("childLockPreference"), "childLockAutoSwitch")
        flags(d.get("autoCleanPreference"), "autoCleanState")
        flags(d.get("quietPeriod"), "quietPeriodSwitch")
        p = d.get("autoPreference")
        if isinstance(p, dict) and "roomSize" in p:
            put(p, autoPreferenceType=pick(prefs, p.get("autoPreferenceType"), n), roomSize=450 if a else 900)
        for key in ("nightLight", "nightlight"):
            flags(d.get(key), "nightLightSwitch")
            put(d.get(key), brightness=45 if a else 70)
        put(d.get("screenPreference"), screenOnType=member("PurifierScreenOnType", "SCHEDULED", 2),
            screenStartTime=32400 if a else 21600, screenEndTime=72000 if a else 82800)
        put(d.get("childLockPreference"), childLockAutoSwitchTime=300 if a else 180)
        clean = d.get("autoCleanPreference")
        if isinstance(clean, dict) and clean.get("autoCleanState"):
            put(clean, autoCleanRemainTime=45, autoCleanTotalTime=90)
        if "aqiLightMode" in d:
            d["aqiLightMode"] = pick(members("PurifierAqiLightMode"), d["aqiLightMode"], n)
        if "group" in d:
            d["group"] = pick(members("PurifierHealthProtectProfile"), d["group"], n)
        q = d.get("quietPeriod")
        if isinstance(q, dict):
            put(q, modeIdx=pick(members("PurifierQuietPeriodMode"), q.get("modeIdx"), n),
                startTime=75600 if a else 81000, endTime=25200 if a else 28800)

    return four_reads(c, fill)


# --------------------------------------------------------------------------- fans


def fan(c):
    levels = c.cap("fan_levels", [])

    def fill(d, n, r, flags):
        a = n == 0
        run = level(levels, d.get("fanSpeedLevel"), 0.6 if a else 0.25)
        # Temperatures are tenths of a degree Fahrenheit on real fans.
        put(d, powerSwitch=a, workMode=pick(c.modes(), d.get("workMode"), n), fanSpeedLevel=run,
            manualSpeedLevel=level(levels, run, 0.9 if a else 0.5), temperature=781 if a else 694,
            timerRemain=TIMERS[r], scheduleCount=1)
        flags(d, "screenSwitch", "screenState", "oscillationSwitch", "oscillationState", "horizontalOscillationState",
              "verticalOscillationState", "muteSwitch", "muteState", "childLock", "displayingType")
        s = d.get("sleepPreference")
        if isinstance(s, dict):
            put(s, sleepPreferenceType=pick(c.cap("sleep_preferences"), s.get("sleepPreferenceType"), n))
            flags(s, "oscillationSwitch", "oscillationState", "fallAsleepRemain", "autoChangeFanLevelSwitch",
                  "initFanSpeedLevel")
        put(d.get("oscillationCoordinate"), yaw=70 if a else 20, pitch=35 if a else 55)
        put(d.get("oscillationRange"), left=30 if a else 15, right=120 if a else 60, top=80 if a else 100,
            bottom=10 if a else 20)

    return four_reads(c, fill)


# --------------------------------------------------------------------------- bulbs, outlets, switches


def bulb(c):
    out = []
    for n in (0, 1):
        body, d = c.new()
        a = n == 0
        put(d, deviceStatus=a, action=a, enabled=a, brightNess=35 if a else 60, brightness=35 if a else 60,
            activeTime=2400 if a else 0, colorTemp=40 if a else 15, hue=2500 if a else 8750,
            saturation=4250 if a else 9000, value=55 if a else 30, red=200 if a else 0, green=120 if a else 0,
            blue=30 if a else 0)
        if not a and "colorMode" in d:
            d["colorMode"] = "white"
        put(d.get("light"), action=a, brightness=35 if a else 60, colorTempe=40 if a else 15)
        out.append([Read(body)])
    return out


def outlet(c):
    out = []
    for n in (0, 1):
        body, d = c.new()
        a = n == 0
        if c.isa("VeSyncOutlet7A"):
            put(d, deviceStatus=a, activeTime=3600 if a else 0, energy=2.75 if a else 0.4,
                power="3a980:3a980" if a else "12.5", voltage="7a31f:7a24d" if a else "121.4")
            out.append([Read(body)])
            continue
        on = a
        power = 143.6 if on else 0
        put(d, deviceStatus=on, enabled=on, powerSwitch_1=on, activeTime=3600 if on else 0, power=power,
            voltage=118.7 if a else 229.4, energy=3.25 if a else 0.8, current=1.21 if on else 0,
            highestVoltage=250 if a else 260, voltagePtStatus=a, realTimePower=power,
            realTimeVoltage=118.7 if a else 229.4, electricalEnergy=3.25 if a else 0.8,
            voltageUpperThreshold=265 if a else 270, currentUpperThreshold=13 if a else 15,
            nightLightBrightness=80 if a else 25)
        if "nightLightStatus" in d:
            d["nightLightStatus"] = pick(c.cap("nightlight_modes"), d["nightLightStatus"], n)
        put(d, nightLightAutomode="manual" if a else "auto", nightLightAutoMode="manual" if a else "auto")
        subs = d.get("subDevices")
        if isinstance(subs, list):
            mine = c.dev.sub_device_no
            for s in subs:
                own = s.get("subDeviceNo") == mine
                # The other socket disagrees, so reading the wrong one shows.
                put(s, subDeviceStatus=(not a) if own else a)
            put(d, deviceStatus=True, power=143.6)
        out.append([Read(body)])
    return out


def switch(c):
    out = []
    for n in (0, 1):
        body, d = c.new()
        a = n == 0
        put(d, deviceStatus=a, activeTime=1800 if a else 0, brightness=45 if a else 70, indicatorlightStatus=not a,
            rgbStatus=a)
        put(d.get("rgbValue"), red=240 if a else 20, green=90 if a else 180, blue=15 if a else 60)
        out.append([Read(body)])
    return out


# --------------------------------------------------------------------------- thermostat


def thermostat(c, config):
    W, S = "ThermostatWorkModes", "ThermostatWorkStatusCodes"
    modes = members(W)
    routines = [{"name": "Sleep", "routineId": 3}, {"name": "Office", "routineId": 7}]

    body1, d = c.new()
    put(d, supportMode=modes, workMode=member(W, "HEAT", 1), workStatus=member(S, "HEATING", 1),
        fanMode=member("ThermostatFanModes", "CIRCULATE", 3), fanStatus=1, routineRunningId=7, tempUnit="f",
        temperature=63.4, humidity=41, heatToTemp=69, coolToTemp=78, lockStatus=True,
        scheduleOrHold=member("ThermostatScheduleOrHoldOptions", "ON_SCHEDULE", 1),
        holdEndTime=core.FIXED_NOW + 7200, holdOption=member("ThermostatHoldOptions", "TWO_HOURS", 3), deadband=3,
        ecoType=member("ThermostatEcoTypes", "ECO_FIRST", 4), alertStatus=1, routines=routines)
    # pyvesync reads the codes inside reminder and alarm entries as errors, so leave both lists empty.
    cfg = {**config, "mcuVersion": "1.2.3", "hvacCapcity": 2, "timeStamp": core.FIXED_NOW - 60, "timeZone": 1,
           "offsetInSec": 3600, "timeFmt": 1, "dateFmt": 1, "fanDelayTime": 90, "fanCirTime": 1200,
           "hvacProtecTime": 240, "hvacMinOnTime": 200, "auxMinOnTime": 150, "screenBrightness": 55,
           "standbyTimeOut": 45, "auxLowBalanceTemp": 15, "auxHighBalanceTemp": 35, "keyTone": False,
           "smartScheduleEnabled": True, "timeToTempEnabled": False, "earlyOnEnabled": True,
           "reminderList": [], "alarmList": []}
    first = [Read(body1)]
    if "get_configuration" in c.entry.cmds:
        first.append(Command("get_configuration", body=cfg))
    if "set_mode_emergency_heat" in c.entry.cmds:
        first.append(Command("set_mode_emergency_heat"))
    emergency = copy.deepcopy(body1)
    put(fields_of(emergency), workMode=member(W, "EM_HEAT", 4), workStatus=member(S, "EM_HEATING", 3))
    first.append(Read(emergency, GAP))

    body2, d = c.new()
    put(d, supportMode=[m for m in modes if m != member(W, "SMART_AUTO", 5)], workMode=member(W, "COOL", 2),
        workStatus=member(S, "COOLING", 2), fanMode=member("ThermostatFanModes", "ON", 2), fanStatus=1,
        tempUnit="c", temperature=26.5, humidity=64, heatToTemp=19, coolToTemp=24, lockStatus=False,
        scheduleOrHold=member("ThermostatScheduleOrHoldOptions", "VACATION", 3), holdEndTime=0,
        holdOption=member("ThermostatHoldOptions", "UNTIL_NEXT_SCHEDULED_ITEM", 2), deadband=2,
        safetyTempLow="5.00", safetyTempHigh="35.00", ecoType=member("ThermostatEcoTypes", "COMFORT_FIRST", 2),
        alertStatus=0, routines=routines[:1])
    if "routineRunningId" in d:
        d["routineRunningId"] = None
    idle = copy.deepcopy(body2)
    put(fields_of(idle), workStatus=member(S, "OFF", 0), fanStatus=0, temperature=23.8,
        scheduleOrHold=member("ThermostatScheduleOrHoldOptions", "NOT_SCHEDULE_NOT_HOLD", 0))
    return [first, [Read(body2), Read(idle, GAP)]]


# --------------------------------------------------------------------------- fryers


class Cook:
    def __init__(self, c, n, unit):
        modes = list(c.dev.cook_modes.values())
        default = c.dev.get_cook_mode()
        # Ordinary cooks; leave out hour-long drying and proofing presets.
        others = [m for m in modes if m is not default and m.cook_time <= 2700] or modes
        cfg = others[(n * 2 + 1) % len(others)]
        r = cfg.to_recipe(unit)
        lim = cfg.limits(unit)
        step = getattr(lim, "step", 5) or 5
        snapped = lim.min_temp + round((r.target_temp - lim.min_temp) / step) * step
        temp = snapped - step if snapped - step >= lim.min_temp else min(lim.max_temp, snapped + step)
        secs = r.cook_time + 120
        tl = getattr(cfg, "time_limits", None)
        if tl is not None:
            inc = 2 * (tl.step_seconds or 60)
            secs = r.cook_time + inc if r.cook_time + inc <= tl.max_seconds else max(tl.min_seconds, r.cook_time - inc)
        self.mode, self.name, self.id, self.type = cfg.api_mode, r.recipe_name, r.recipe_id, r.recipe_type
        self.temp = temp
        self.time = c.dev.convert_time_for_api(secs)
        self.left = max(1, self.time * 2 // 3)


def wire_status(c, *wanted):
    """The first wire status of this fryer that maps to one of `wanted`."""
    smap = c.entry.entry.status_map
    for w in wanted:
        for k, v in smap.items():
            if val(v) == w:
                return k
    return None


def fryer(c):
    U = const.TemperatureUnits
    dev = c.dev
    own = dev.temp_unit
    other = U.CELSIUS if own == U.FAHRENHEIT else U.FAHRENHEIT

    def unit_text(old, unit):
        return unit.label if isinstance(old, str) and len(old) > 1 else unit.value

    preheat = "preheat" in [val(f) for f in dev.features]
    out = []

    if "returnStatus" in c.base:
        k = Cook(c, 0, other)
        body, d = c.new()
        d["returnStatus"] = {"curentTemp": k.temp - 60, "mode": k.mode, "preheatLastTime": 3, "preheatSetTime": 5,
                             "cookStatus": wire_status(c, "heating", "cooking"), "targetTemp": k.temp,
                             "tempUnit": other.label, "customRecipe": k.name}
        later = copy.deepcopy(body)
        fields_of(later)["returnStatus"] = {
            "curentTemp": k.temp, "cookSetTemp": k.temp, "mode": k.mode, "cookSetTime": k.time,
            "cookLastTime": k.left, "cookStatus": wire_status(c, "cooking"), "tempUnit": other.label,
            "customRecipe": k.name}
        out.append([Read(body), Read(later, GAP)])
        k = Cook(c, 1, own)
        body, d = c.new()
        put(d["returnStatus"], curentTemp=k.temp - 8, cookSetTemp=k.temp, mode=k.mode, cookSetTime=k.time,
            cookLastTime=k.left, cookStatus=wire_status(c, "cookStop", "pullOut"), customRecipe=k.name)
        out.append([Read(body)])
        return out

    if "stepArray" in c.base:
        def step(k, left):
            return {"cookSetTime": k.time, "cookTemp": k.temp, "mode": k.mode, "cookLastTime": left, "shakeTime": 0,
                    "cookEndTime": 0, "recipeName": k.name, "recipeId": k.id, "recipeType": k.type}

        k = Cook(c, 0, other)
        body, d = c.new()
        # currentTemp is always Celsius on these models.
        put(d, stepArray=[step(k, k.left)], stepIndex=0, tempUnit=unit_text(d.get("tempUnit"), other),
            cookStatus=wire_status(c, "cookStop", "pullOut"), totalTimeRemaining=k.left + 30, currentTemp=165,
            startTime=core.FIXED_NOW - 400)
        later = copy.deepcopy(body)
        put(fields_of(later), cookStatus=wire_status(c, "cookEnd", "pullOut"), totalTimeRemaining=0, currentTemp=150)
        fields_of(later)["stepArray"][0]["cookLastTime"] = 0
        out.append([Read(body), Read(later, GAP)])

        k = Cook(c, 1, own)
        body, d = c.new()
        put(d, stepArray=[step(k, k.time)], stepIndex=0, cookStatus=wire_status(c, "ready", "pullOut"),
            totalTimeRemaining=k.time, currentTemp=25, startTime=core.FIXED_NOW - 90)
        later = copy.deepcopy(body)
        smap = c.entry.entry.status_map
        heat = "preheating" if "preheating" in smap else wire_status(c, "heating", "cooking")
        put(fields_of(later), cookStatus=heat, currentTemp=95)
        if preheat:
            put(fields_of(later), preheatSetTime=300, preheatLastTime=210, preheatTemp=k.temp,
                totalTimeRemaining=k.time + 210)
        out.append([Read(body), Read(later, GAP)])
        return out

    if "statusList" in c.base:
        Ch, Sync = const.AirFryerChamber, const.AirFryerSyncType
        chambers = list(dev.supported_chambers)

        def item(ch, k, status, left, total=None, hold=0):
            return {"cookStatus": status, "chamber": int(ch), "cookSetTime": k.time, "cookTemp": k.temp,
                    "mode": k.mode, "currentRemainingTime": left, "totalTimeRemaining": left if total is None else total,
                    "startTime": core.FIXED_NOW - 300, "recipeType": k.type, "recipeId": k.id, "recipeName": k.name,
                    "upc": "", "holdTime": hold}

        k, k2 = Cook(c, 0, other), Cook(c, 1, other)
        body, d = c.new()
        put(d, tempUnit=unit_text(d.get("tempUnit"), other), syncType=int(Sync.OFF), workChamber=int(Ch.BOTH),
            statusList=[item(Ch.CHAMBER_1, k, wire_status(c, "cookStop", "pullOut"), k.left),
                        item(Ch.CHAMBER_2, k2, wire_status(c, "cooking"), k2.left, k2.left + 20)])
        later = copy.deepcopy(body)
        put(fields_of(later), workChamber=int(Ch.CHAMBER_2),
            statusList=[item(Ch.CHAMBER_2, k2, wire_status(c, "cookEnd", "pullOut"), 0)])
        out.append([Read(body), Read(later, GAP)])

        k = Cook(c, 2, own)
        body, d = c.new()
        put(d, tempUnit=unit_text(d.get("tempUnit"), own))
        if Ch.WHOLE in chambers:
            put(d, syncType=int(Sync.OFF), workChamber=int(Ch.WHOLE),
                statusList=[item(Ch.WHOLE, k, wire_status(c, "cooking"), k.left)])
            out.append([Read(body)])
        else:
            k2 = Cook(c, 3, own)
            hold = 300
            k.time = k2.time + hold
            left = k.time - 60
            put(d, syncType=int(Sync.SYNC), workChamber=int(Ch.BOTH), statusList=[
                item(Ch.CHAMBER_1, k, wire_status(c, "cooking"), left),
                item(Ch.CHAMBER_2, k2, wire_status(c, "hold", "cooking"), k2.time, left, hold)])
            later = copy.deepcopy(body)
            fields_of(later)["statusList"][0]["cookStatus"] = wire_status(c, "cookStop", "pullOut")
            out.append([Read(body), Read(later, GAP)])
        return out
    return []


BUILDERS = {"humidifier": humidifier, "purifier": purifier, "fan": fan, "bulb": bulb, "outlet": outlet,
            "switch": switch, "fryer": fryer}


# --------------------------------------------------------------------------- recording


class _Complaints(logging.Handler):
    def __init__(self):
        super().__init__(logging.WARNING)
        self.seen = []

    def emit(self, record):
        self.seen.append((record.getMessage().strip().splitlines() or [""])[0][:160])


def _complaints(entry, body):
    """What pyvesync logs at WARNING or above while reading `body`."""
    tr = entry.drv.build(entry.raw)
    h = _Complaints()
    # Upstream tests may have reconfigured these loggers.
    loggers = [lg for n, lg in logging.root.manager.loggerDict.items()
               if n.split(".")[0] == "pyvesync" and isinstance(lg, logging.Logger)]
    saved = [(lg, lg.handlers, lg.level, lg.propagate, lg.disabled) for lg in loggers]
    disabled = logging.root.manager.disable
    for lg in loggers:
        lg.handlers, lg.propagate, lg.disabled = [h], False, False
        lg.setLevel(logging.WARNING)
    logging.disable(logging.NOTSET)
    try:
        step = entry.drv.call(tr, "get_details", resp=body)
    finally:
        logging.disable(disabled)
        for lg, lg.handlers, level_, lg.propagate, lg.disabled in saved:
            lg.setLevel(level_)
    if "error" in step:
        return [step["error"]]
    return h.seen


def _same(a, b):
    return core.dumps(a) == core.dumps(b)


def generate(entry, wrap, config, warn):
    """Record the status variant traces of one synthetic.Entry."""
    if entry.details is None or not isinstance(fields_of(entry.details), dict):
        return
    probe = entry.start()
    c = Ctx(entry, probe.device)
    if entry.fam == "thermostat":
        variants = thermostat(c, config)
    elif entry.fam in BUILDERS:
        variants = BUILDERS[entry.fam](c)
    else:
        warn(f"{entry.key}: no status variants for family {entry.fam}")
        return
    if not variants:
        warn(f"{entry.key}: no status variants for this status shape")
        return
    known = set(_complaints(entry, entry.details))
    count = 0
    for steps in variants:
        if len(steps) == 1 and isinstance(steps[0], Read) and _same(steps[0].body, entry.details):
            continue
        count += 1
        label = f"statusVariants::{count}"
        bad = [m for s in steps if isinstance(s, Read) for m in _complaints(entry, s.body) if m not in known]
        if bad:
            warn(f"{entry.key}: dropped {label}, pyvesync complains: {bad[0]}")
            continue
        tr = entry.drv.build(entry.raw)
        for s in steps:
            if isinstance(s, Read):
                core.Clock.now += s.wait
                entry.drv.call(tr, "get_details", resp=s.body)
            elif s.body is not None:
                entry.drv.call(tr, s.method, s.args, resp=wrap(s.body))
            else:
                entry.run(tr, s.method, (s.args, {}))
        core.Clock.now = float(core.FIXED_NOW)
        entry.finish(tr, label)
