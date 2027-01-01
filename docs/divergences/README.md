# Divergences from pyvesync

tsvesync follows pyvesync closely. These notes record where it intentionally behaves differently, why, and which tests cover the difference. Most also list additions and surprising upstream behavior that was kept.

- [core.md](core.md): Client API shape, session storage, bounded region changes, discovery and polling details, and optional rate limiting.
- [shared.md](shared.md): Behavior common to all devices, such as refusing non-finite numbers, the `device.id` format and `refreshTimer()`.
- [purifier-core.md](purifier-core.md): Core, Vital, Everest Air, Sprout Air and 131 purifiers, mainly the V2 timer requests used by the VeSync app and Sprout Air's four fan speeds.
- [purifier-ext.md](purifier-ext.md): Vital Pet and Eleva purifiers, with looser enum arguments and `statusLagSeconds`.
- [humidifier-classic.md](humidifier-classic.md): Classic, Dual, LV600S (LUH-A602S) and OasisMist humidifiers, fixing `autoEnabled`, timers, toggling and warm mist state.
- [humidifier-modern.md](humidifier-modern.md): Superior 6000S, Sprout and LV600S (LUH-A603S) humidifiers, fixing `autoEnabled` and the argument-less drying toggle.
- [fan.md](fan.md): Tower and pedestal fans, fixing argument-less speed changes and oscillation state, and adding Celsius readings.
- [outlet.md](outlet.md): Outlets and plugs, fixing ESO15-TB socket state, ESW15 timer handling and energy history without a `uuid`.
- [switch.md](switch.md): Wall and dimmer switches, refusing invalid backlight colors and keeping the power state after backlight commands.
- [bulb.md](bulb.md): Bulbs, fixing color comparison and power state on the ESL100MC, ESL100 timers, and adding `setLevel()`.
- [thermostat.md](thermostat.md): Aura thermostat, making `getConfiguration()` work, updating state after commands and adding Celsius setters.
- [fryer.md](fryer.md): Air fryers, with stricter input checks, including `readyStart`, and a fix for CS158 offline status.

The LDH-H251S dehumidifier has no note because pyvesync does not support it. It and other local model codes are defined in `src/core/localDevices.ts`.

To add an entry, see [Recording a divergence](../CONTRIBUTING.md#recording-a-divergence).
