import assert from 'node:assert/strict';

import { fanConfig } from '../src/lib/vesyncFan';
import { fanModules } from '../src/lib/fans';
import { VeSyncAirBaseV2 } from '../src/lib/fans/airBaseV2';
import { VeSync } from '../src/lib/vesync';

const REGIONS = ['LAP-C341S-WUS', 'LAP-C341S-WUSZ', 'LAP-C341S-WEU'];

function makeFan(deviceType: string): any {
    return new VeSyncAirBaseV2({
        cid: 'test-cid',
        deviceName: 'Config Test Unit',
        deviceStatus: 'off',
        deviceType,
        configModule: 'module',
        connectionStatus: 'online'
    }, {} as VeSync);
}

class TestEleva extends VeSyncAirBaseV2 {
    public readonly requests: Array<{ method: string; payload: Record<string, any> }> = [];

    constructor() {
        super({
            cid: 'test-cid',
            deviceName: 'Eleva Wire Unit',
            deviceStatus: 'off',
            deviceType: 'LAP-C341S-WUSZ',
            configModule: 'module',
            connectionStatus: 'online'
        }, {} as VeSync);
        this.details.manualSpeedLevel = 2;
        this.details.speed = 2;
        this.details.mode = 'manual';
    }

    protected async callApi(
        _endpoint: string,
        _method: string,
        data: any,
        _headers: Record<string, string>
    ): Promise<[any, number]> {
        this.requests.push({
            method: data?.payload?.method ?? '',
            payload: data?.payload?.data ?? {}
        });
        return [{ code: 0, result: { code: 0, result: {} } }, 200];
    }

    protected buildApiDict(method: string): [Record<string, any>, Record<string, any>] {
        return [{}, { payload: { method, source: 'APP', data: {} } }];
    }

    protected checkV2Response(): boolean {
        return true;
    }

    override async getDetails(): Promise<Boolean> {
        this.connectionStatus = 'online';
        return true;
    }
}

async function run(): Promise<void> {
    for (const deviceType of REGIONS) {
        assert.equal(fanModules[deviceType], VeSyncAirBaseV2, `${deviceType} should use VeSyncAirBaseV2`);

        const config = fanConfig[deviceType];
        assert.ok(config, `fanConfig entry for ${deviceType} should exist`);
        assert.deepEqual(config.levels, [1, 2, 3, 4], 'Eleva 300X has four manual levels');
        assert.deepEqual(config.modes, ['sleep', 'manual', 'auto'], 'Eleva 300X modes');
        assert.ok(config.features.includes('air_quality'), 'air_quality feature must be advertised');
    }

    // Unlisted regional variants go through the real device-creation path (not the first LAP class)
    const manager: any = new VeSync('test-user', 'test-password');
    assert.equal(manager.processDevices([{
        cid: 'unlisted-cid',
        deviceName: 'Unlisted Eleva',
        deviceStatus: 'off',
        deviceType: 'LAP-C341S-WJP',
        configModule: 'module',
        connectionStatus: 'online'
    }]), true, 'LAP-C341S-WJP should be created');
    const created = manager.fans[0];
    assert.ok(created instanceof VeSyncAirBaseV2, 'LAP-C341S-WJP should become VeSyncAirBaseV2');
    assert.deepEqual(created.getSupportedModes(), ['sleep', 'manual', 'auto']);
    assert.deepEqual((created as any).config.levels, [1, 2, 3, 4], 'Unlisted variant gets the Eleva config');

    // Power switch payloads follow the V2 path used by Vital and Everest
    const device = makeFan('LAP-C341S-WUSZ');
    assert.equal(device.requiresPowerSwitchPayload(), true, 'LAP-C341S should use the power switch payload');
    assert.deepEqual(device.getSupportedModes(), ['sleep', 'manual', 'auto']);

    // An unlisted regional variant picks up the Eleva config through the C341S substring match
    assert.deepEqual(makeFan('LAP-C341S-WJP').getSupportedModes(), ['sleep', 'manual', 'auto']);

    // Wire payloads follow api/vesyncfan/LAP-C341S-WUSZ.yaml
    const wire = new TestEleva();
    assert.equal(await wire.turnOn(), true);
    assert.deepEqual(wire.requests.pop(), { method: 'setSwitch', payload: { powerSwitch: 1, switchIdx: 0 } });
    assert.equal(await wire.turnOff(), true);
    assert.deepEqual(wire.requests.pop(), { method: 'setSwitch', payload: { powerSwitch: 0, switchIdx: 0 } });

    wire.requests.length = 0;
    assert.equal(await wire.changeFanSpeed(3), true);
    assert.deepEqual(wire.requests.find(req => req.method === 'setLevel'), {
        method: 'setLevel',
        payload: { levelIdx: 0, levelType: 'wind', manualSpeedLevel: 3 }
    });

    wire.requests.length = 0;
    assert.equal(await wire.setMode('sleep'), true);
    assert.deepEqual(wire.requests.pop(), { method: 'setPurifierMode', payload: { workMode: 'sleep' } });
    wire.requests.length = 0;
    // Manual mode is entered by resending the last manual level (3, set above), as for Vital,
    // rather than the YAML's setPurifierMode workMode=manual
    assert.equal(await wire.setMode('manual'), true);
    assert.deepEqual(wire.requests, [{
        method: 'setLevel',
        payload: { levelIdx: 0, levelType: 'wind', manualSpeedLevel: 3 }
    }]);

    // Other LAP-C models are unaffected by the Eleva entries
    assert.deepEqual(makeFan('LAP-C601S-WUS').getSupportedModes(), fanConfig['LAP-C601S-WUS'].modes);
}

run().then(() => {
    console.log('Eleva 300X parity checks passed');
}).catch(err => {
    console.error(err);
    process.exit(1);
});
