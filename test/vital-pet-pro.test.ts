import assert from 'node:assert/strict';

import { fanConfig } from '../src/lib/vesyncFan';
import { fanModules } from '../src/lib/fans';
import { VeSyncAirBaseV2 } from '../src/lib/fans/airBaseV2';
import { VeSync } from '../src/lib/vesync';

const MODELS = ['LAP-P501S-WUSR', 'LAP-P501S-AUSR'];

/** Status payload shape returned by a real LAP-P501S-WUSR (identifiers removed). */
const STATUS = {
    powerSwitch: 1,
    filterLifePercent: 74,
    workMode: 'manual',
    manualSpeedLevel: 1,
    fanSpeedLevel: 1,
    childLockSwitch: 0,
    screenSwitch: 0,
    screenState: 0,
    PM25: 1,
    AQLevel: 1,
    errorCode: 0
};

class TestPetPro extends VeSyncAirBaseV2 {
    public readonly requests: Array<{ method: string; payload: Record<string, any> }> = [];

    constructor(deviceType = 'LAP-P501S-WUSR') {
        super({
            cid: 'test-cid',
            deviceName: 'Pet Pro Wire Unit',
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
        return [{ code: 0, result: { code: 0, result: method === 'getPurifierStatus' ? STATUS : {} } }, 200];
    }

    protected buildApiDict(method: string): [Record<string, any>, Record<string, any>] {
        return [{}, { payload: { method, source: 'APP', data: {} } }];
    }
}

async function run(): Promise<void> {
    // Registration and configuration for each listed model
    for (const model of MODELS) {
        assert.equal(fanModules[model], VeSyncAirBaseV2);
        assert.equal(fanConfig[model].module, 'VeSyncAirBaseV2');
        assert.deepEqual(fanConfig[model].levels, [1, 2, 3]);
        assert.deepEqual(fanConfig[model].modes, ['sleep', 'manual']);
    }

    // An unlisted regional variant resolves the same configuration
    const variant = new TestPetPro('LAP-P501S-WEU');
    assert.equal(variant.getMaxFanSpeed(), 3);
    assert.deepEqual(variant.getSupportedModes(), ['sleep', 'manual']);

    const device = new TestPetPro();
    assert.equal(device.getMaxFanSpeed(), 3);
    assert.equal(device.hasFeature('air_quality'), true);
    assert.equal(device.hasFeature('filter_life'), true);
    // The device rejects the auto and pet work modes
    assert.equal(device.hasFeature('auto_mode'), false);
    assert.equal(device.hasFeature('pet_mode'), false);

    // Status is parsed with the bypassV2 purifier fields, so a running device reads as on
    assert.equal(await device.getDetails(), true);
    assert.equal(device.requests[0].method, 'getPurifierStatus');
    assert.equal(device.deviceStatus, 'on');
    assert.equal(device.mode, 'manual');
    assert.equal(device.speed, 1);
    assert.equal(device.filterLife, 74);
    device.requests.length = 0;

    // Power uses the powerSwitch payload
    assert.equal(await device.turnOff(), true);
    assert.deepEqual(device.requests[0], { method: 'setSwitch', payload: { powerSwitch: 0, switchIdx: 0 } });
    device.requests.length = 0;
    assert.equal(await device.turnOn(), true);
    assert.deepEqual(device.requests[0], { method: 'setSwitch', payload: { powerSwitch: 1, switchIdx: 0 } });
    device.requests.length = 0;

    // Fan levels 1-3 use the manualSpeedLevel payload; 4 is refused before a request is made
    assert.equal(await device.changeFanSpeed(3), true);
    assert.deepEqual(device.requests[0], {
        method: 'setLevel',
        payload: { levelIdx: 0, levelType: 'wind', manualSpeedLevel: 3 }
    });
    device.requests.length = 0;
    assert.equal(await device.changeFanSpeed(4), false);
    assert.equal(device.requests.length, 0);

    // Sleep mode
    assert.equal(await device.setMode('sleep'), true);
    assert.deepEqual(device.requests[0], { method: 'setPurifierMode', payload: { workMode: 'sleep' } });
}

run().then(() => {
    console.log('Vital Pet Pro checks passed');
}).catch(err => {
    console.error(err);
    process.exit(1);
});
