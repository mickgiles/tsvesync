import assert from 'node:assert/strict';

import { fanConfig } from '../src/lib/vesyncFan';
import { fanModules } from '../src/lib/fans';
import { VeSyncDehumidifier } from '../src/lib/fans/dehumidifier';
import { VeSync } from '../src/lib/vesync';

/** Status payload shape returned by a real LDH-H251S-WUS (identifiers removed). */
const STATUS = {
    powerSwitch: 1,
    humidity: 33,
    targetHumidity: 40,
    workState: 'onStandby',
    workMode: 'auto',
    fanSpeedLevel: 3,
    manualSpeedLevel: 1,
    tankInPlace: 1,
    screenSwitch: 1,
    screenState: 1,
    errorCodes: [],
    filterLifePercent: 33,
    childLockSwitch: 0
};

type Reply = { code: number; result?: Record<string, any> };

class TestDehumidifier extends VeSyncDehumidifier {
    public readonly requests: Array<{ method: string; payload: Record<string, any> }> = [];
    public replies: Record<string, Reply> = {};

    constructor(deviceType = 'LDH-H251S-WUS') {
        super({
            cid: 'test-cid',
            deviceName: 'Dehumidifier Wire Unit',
            deviceStatus: 'off',
            deviceType,
            configModule: 'module',
            connectionStatus: 'online'
        }, {} as VeSync);
    }

    protected async callApi(
        _endpoint: string,
        _method: string,
        data: any,
        _headers: Record<string, string>
    ): Promise<[any, number]> {
        const method = data?.payload?.method ?? '';
        this.requests.push({ method, payload: data?.payload?.data ?? {} });
        const reply = this.replies[method] ?? { code: 0, result: method === 'getDeHumidifierStatus' ? STATUS : {} };
        return [{ code: 0, result: reply }, 200];
    }

    protected buildApiDict(method: string): [Record<string, any>, Record<string, any>] {
        return [{}, { payload: { method, source: 'APP', data: {} } }];
    }
}

async function run(): Promise<void> {
    // Registration and configuration
    assert.equal(fanModules['LDH-H251S-WUS'], VeSyncDehumidifier);
    assert.equal(fanConfig['LDH-H251S-WUS'].module, 'VeSyncDehumidifier');

    const manager: any = new VeSync('offline', 'offline');
    manager.processDevices(['LDH-H251S-WUS', 'LDH-H251S-WEU', 'LDH-UNKNOWN'].map(deviceType => ({
        deviceType, cid: deviceType, deviceName: deviceType, configModule: 'module'
    })));
    assert.deepEqual(manager.fans.map((fan: VeSyncDehumidifier) => fan.deviceType), ['LDH-H251S-WUS', 'LDH-H251S-WEU']);
    for (const fan of manager.fans) assert.ok(fan instanceof VeSyncDehumidifier);

    const device = new TestDehumidifier();
    assert.ok(Number.isNaN(device.filterLife));
    assert.ok(Number.isNaN(device.humidity));
    assert.ok(Number.isNaN(device.targetHumidity));
    assert.equal(device.getMaxFanSpeed(), 3);
    assert.deepEqual(device.getSupportedModes(), ['auto', 'ventilation']);
    assert.equal(device.hasFeature('target_humidity'), true);
    assert.equal(device.hasFeature('child_lock'), true);

    // An unlisted regional variant still resolves the dehumidifier configuration
    const variant = new TestDehumidifier('LDH-H251S-WEU');
    assert.equal(variant.getMaxFanSpeed(), 3);
    assert.deepEqual(variant.getSupportedModes(), ['auto', 'ventilation']);

    // Status parsing
    assert.equal(await device.getDetails(), true);
    assert.deepEqual(device.requests.pop(), { method: 'getDeHumidifierStatus', payload: {} });
    assert.equal(device.deviceStatus, 'on');
    assert.equal(device.mode, 'auto');
    assert.equal(device.humidity, 33);
    assert.equal(device.targetHumidity, 40);
    assert.equal(device.speed, 3);
    assert.equal(device.filterLife, 33);
    assert.equal(device.childLock, false);
    assert.equal(device.displayEnabled, true);
    assert.equal(device.tankInPlace, true);
    assert.equal(device.workState, 'onStandby');
    assert.equal(device.isDehumidifying, false);
    assert.deepEqual(device.errorCodes, []);

    // A status without a power state marks the device offline
    device.replies.getDeHumidifierStatus = { code: 0, result: {} };
    assert.equal(await device.getDetails(), false);
    assert.equal(device.connectionStatus, 'offline');
    delete device.replies.getDeHumidifierStatus;
    assert.equal(await device.getDetails(), true);
    assert.equal(device.connectionStatus, 'online');
    device.requests.length = 0;

    // Power
    assert.equal(await device.turnOff(), true);
    assert.deepEqual(device.requests.pop(), { method: 'setSwitch', payload: { powerSwitch: 0, switchIdx: 0 } });
    assert.equal(device.deviceStatus, 'off');
    assert.equal(await device.turnOn(), true);
    assert.deepEqual(device.requests.pop(), { method: 'setSwitch', payload: { powerSwitch: 1, switchIdx: 0 } });
    assert.equal(device.deviceStatus, 'on');

    // Target humidity: 35-70 is accepted, anything else is refused before a request is made
    assert.equal(await device.setHumidity(45), true);
    assert.deepEqual(device.requests.pop(), { method: 'setTargetHumidity', payload: { targetHumidity: 45 } });
    assert.equal(device.targetHumidity, 45);
    for (const invalid of [30, 34, 71, 80, 45.5, Number.NaN]) {
        assert.equal(await device.setHumidity(invalid), false);
    }
    assert.equal(device.requests.length, 0);
    assert.equal(device.targetHumidity, 45);

    device.replies.getDeHumidifierStatus = { code: 0, result: { ...STATUS, workState: 'dehumidification', targetHumidity: 45 } };
    assert.equal(await device.getDetails(), true);
    assert.equal(device.isDehumidifying, true);
    device.requests.length = 0;

    // Modes
    assert.equal(await device.setMode('ventilation'), true);
    assert.deepEqual(device.requests.pop(), { method: 'setWorkMode', payload: { workMode: 'ventilation' } });
    assert.equal(device.mode, 'ventilation');
    assert.equal(device.isDehumidifying, false);
    assert.equal(await device.autoMode(), true);
    assert.equal(device.isDehumidifying, false);
    assert.deepEqual(device.requests.pop(), { method: 'setWorkMode', payload: { workMode: 'auto' } });
    assert.equal(device.mode, 'auto');
    assert.equal(await device.setMode('manual'), false);
    assert.equal(device.requests.length, 0);

    // A manual fan level moves the device into ventilation mode
    assert.equal(await device.changeFanSpeed(2), true);
    assert.deepEqual(device.requests.pop(), {
        method: 'setLevel',
        payload: { levelIdx: 0, levelType: 'wind', manualSpeedLevel: 2 }
    });
    assert.equal(device.speed, 2);
    assert.equal(device.mode, 'ventilation');
    for (const invalid of [0, 4, 1.5]) {
        assert.equal(await device.changeFanSpeed(invalid), false);
    }
    assert.equal(device.requests.length, 0);

    // Display and child lock
    assert.equal(await device.setDisplay(false), true);
    assert.deepEqual(device.requests.pop(), { method: 'setDisplay', payload: { screenSwitch: 0 } });
    assert.equal(device.displayEnabled, false);
    assert.equal(await device.setChildLock(true), true);
    assert.deepEqual(device.requests.pop(), { method: 'setChildLock', payload: { childLockSwitch: 1 } });
    assert.equal(device.childLock, true);

    // A device-level rejection inside a successful cloud envelope fails the command
    device.replies.setTargetHumidity = { code: 11003000 };
    assert.equal(await device.setHumidity(50), false);
    assert.equal(device.targetHumidity, 45);
}

run().then(() => {
    console.log('Dehumidifier checks passed');
}).catch(err => {
    console.error(err);
    process.exit(1);
});
