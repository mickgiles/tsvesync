import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { VeSyncAirVitalPetPro } from '../src/lib/fans/vitalPetPro';
import { fanConfig } from '../src/lib/vesyncFan';
import { fanModules } from '../src/lib/fans';
import { VeSyncAirBaseV2 } from '../src/lib/fans/airBaseV2';
import { VeSync } from '../src/lib/vesync';

const MODELS = ['WUSR', 'AUSR', 'AUKR', 'AJPR', 'AASR'].map(region => 'LAP-P501S-' + region);
const spec = load(readFileSync(join(__dirname, '../api/vesyncfan/LAP-P501S.yaml'), 'utf8')) as Record<string, any>;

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

class TestPetPro extends VeSyncAirVitalPetPro {
    status: Record<string, any> = { ...STATUS };
    code = 0;
    public readonly requests: Array<{ method: string; payload: Record<string, any> }> = [];

    constructor(deviceType = 'LAP-P501S-WUSR') {
        super({
            cid: 'test-cid',
            deviceName: 'Pet Pro Wire Unit',
            deviceStatus: 'off',
            deviceType,
            configModule: 'module',
            connectionStatus: 'online'
        }, { accountId: 'test', token: 'test', timeZone: 'America/Chicago' } as VeSync);
    }

    protected async callApi(
        _endpoint: string,
        _method: string,
        data: any,
        _headers: Record<string, string>
    ): Promise<[any, number]> {
        assert.equal(_endpoint, spec.update.url);
        assert.equal(_method, 'post');
        assert.equal(data.method, 'bypassV2');
        assert.equal(data.payload.source, 'APP');
        assert.equal(data.cid, 'test-cid');
        assert.equal(data.configModule, 'module');
        const method = data.payload.method;
        this.requests.push({ method, payload: data.payload.data });
        const result = method === 'getPurifierStatus' ? this.status : method === 'addTimerV2' ? { id: 7 } : {};
        return [{ code: 0, result: { code: this.code, result } }, 200];
    }

    async check(name: string, action: Promise<boolean>): Promise<void> {
        assert.equal(await action, true, name);
        const { method, data } = spec[name].json_object.payload;
        assert.deepEqual(this.requests.splice(0), [{ method, payload: data }], name);
    }
}

async function run(): Promise<void> {
    for (const model of MODELS) {
        assert.equal(fanModules[model], VeSyncAirVitalPetPro);
        assert.equal(fanConfig[model].module, 'VeSyncAirVitalPetPro');
        assert.deepEqual(fanConfig[model].levels, [1, 2, 3]);
    }
    const manager: any = new VeSync('test', 'test');
    const types = [...MODELS, 'LAP-P501S-WEU'];
    manager.processDevices(types.map(deviceType => ({ cid: deviceType, deviceName: deviceType, deviceType })));
    assert.equal(manager.fans.length, types.length);
    for (const fan of manager.fans) {
        assert.ok(fan instanceof VeSyncAirBaseV2 && fan instanceof VeSyncAirVitalPetPro);
        assert.equal(fan.getMaxFanSpeed(), 3);
        assert.equal(fan.shouldPollDetailsWhenOffline(), true);
        assert.deepEqual(fan.getSupportedModes(), ['sleep', 'manual', 'auto']);
    }

    const d = new TestPetPro();
    assert.equal(d.hasFeature('auto_mode'), true);
    assert.equal(d.hasFeature('pet_mode'), false);
    assert.equal(await d.setChildLock(true), false);
    assert.equal(await d.setDisplay(true), false);
    await d.check('update', d.getDetails());
    assert.equal(d.deviceStatus, 'on');
    assert.equal(d.mode, 'manual');
    assert.equal(d.speed, 1);
    assert.equal(d.filterLife, 74);
    assert.equal(d.airQualityValue, 1);
    await d.check('turn_off', d.turnOff());
    assert.equal(d.deviceStatus, 'off');
    await d.check('turn_on', d.turnOn());
    await d.check('set_fan_speed', d.changeFanSpeed(3));
    for (const speed of [0, 4, 5, 1.5]) assert.equal(await d.changeFanSpeed(speed), false);
    for (const mode of ['pet', 'turbo', 'odorShieldQuiet']) assert.equal(await d.setMode(mode), false);
    await d.check('set_sleep_mode', d.sleepMode());
    await d.check('set_auto_mode', d.autoMode());
    assert.equal(d.mode, 'auto');
    await d.check('set_auto_mode_type', d.setAutoPreference('ODORSHIELDQUIET'));
    assert.equal(d.autoPreferenceType, 'odorShieldQuiet');
    for (const workMode of ['odorShieldQuiet', 'odorShieldBalanced', 'odorShieldPerformance']) {
        d.status = { ...STATUS, workMode, manualSpeedLevel: 2, fanSpeedLevel: 255 };
        await d.check('update', d.getDetails());
        assert.equal(d.mode, 'auto');
        assert.equal(d.speed, 0);
        assert.equal(d.autoPreferenceType, workMode);
        assert.equal(await d.manualMode(), true);
        assert.equal(d.requests.pop()!.payload.manualSpeedLevel, 2);
        assert.equal(await d.autoMode(), true);
        assert.deepEqual(d.requests.pop(), { method: 'setPurifierMode', payload: { workMode } });
    }
    d.status = { ...STATUS, workMode: 'sleep', manualSpeedLevel: 0, fanSpeedLevel: 5,
        childLockPreference: { childLockAutoSwitch: 0, childLockAutoSwitchTime: 60 },
        screenPreference: { screenOnType: 1 } };
    await d.check('update', d.getDetails());
    assert.equal(d.autoPreferenceType, 'odorShieldPerformance');
    assert.equal(d.speed, 5);
    await d.check('set_manual_mode', d.manualMode());
    await d.check('turn_on_child_lock', d.setChildLock(true));
    await d.check('turn_off_child_lock', d.setChildLock(false));
    await d.check('turn_on_display', d.setDisplay(true));
    await d.check('turn_off_display', d.setDisplay(false));
    d.status.screenPreference = { screenOnType: 2, screenStartTime: 28800, screenEndTime: 79200 };
    await d.check('update', d.getDetails());
    await d.check('scheduled_display', d.setDisplay(true));
    await d.check('set_timer', d.setTimer(0.5));
    d.status.timerRemain = 1500;
    await d.check('update', d.getDetails());
    await d.check('clear_timer', d.clearTimer());
    for (const code of [11003000, 11000000]) {
        d.code = code;
        assert.equal(await d.turnOff(), false);
        assert.equal(await d.changeFanSpeed(3), false);
        assert.equal(await d.autoMode(), false);
        assert.equal(d.deviceStatus, 'on');
        assert.equal(d.speed, 5);
        assert.equal(d.mode, 'sleep');
    }
    d.code = 0;
    d.status = {};
    assert.equal(await d.getDetails(), false);
    assert.equal(d.connectionStatus, 'offline');
    assert.equal(d.deviceStatus, 'on');
}

run().then(() => {
    console.log('Vital Pet Pro checks passed');
}).catch(err => {
    console.error(err);
    process.exit(1);
});
