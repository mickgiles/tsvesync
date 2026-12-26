import { VeSyncAirBaseV2 } from './airBaseV2';

/** LAP-P501S uses the V2 status fields but has its own work modes and preference payloads. */
export class VeSyncAirVitalPetPro extends VeSyncAirBaseV2 {
    private lastAutoType?: string;
    private timerId = 1;

    // Unlike older Vital devices, a nested rejection means the command did not run.
    // Rely on the normal polling cycle: an immediate status read can be stale for 10+ seconds.
    private async request(method: string, data: Record<string, unknown> = {}): Promise<Record<string, any> | null> {
        const [headers, body] = this.buildApiDict(method);
        body.payload.data = data;
        const reply = await this.callApi('/cloud/v2/deviceManaged/bypassV2', 'post', body, headers);
        if (!this.checkResponse(reply, method)) return null;
        const result = reply[0].result;
        if (result?.code !== 0) {
            this.logError(method, `Device error code ${result?.code ?? 'missing'}`);
            return null;
        }
        this.connectionStatus = 'online';
        return result.result ?? {};
    }

    override async getDetails(): Promise<boolean> {
        const status = await this.request('getPurifierStatus');
        if (!status || ![0, 1].includes(status.powerSwitch) || typeof status.workMode !== 'string') {
            this.connectionStatus = 'offline';
            return false;
        }
        super.buildPurifierDict(status);
        if (this.autoPreferences.includes(status.workMode)) {
            this.lastAutoType = status.workMode;
            this.details.mode = this.mode = 'auto';
        }
        this.details.screen_status = status.screenSwitch === 1 ? 'on' : 'off';
        this.details.screenPreference = status.screenPreference;
        this.details.childLockPreference = status.childLockPreference;
        if (!status.timerRemain) {
            this.timer = null;
            this.timerId = 1;
        }
        return true;
    }

    private async power(on: boolean): Promise<boolean> {
        if (!await this.request('setSwitch', { powerSwitch: Number(on), switchIdx: 0 })) return false;
        this.enabled = on;
        this.deviceStatus = on ? 'on' : 'off';
        return true;
    }

    override turnOn(): Promise<boolean> { return this.power(true); }
    override turnOff(): Promise<boolean> { return this.power(false); }

    private updateMode(mode: string, speed: number): void {
        this.deviceStatus = 'on';
        this.enabled = true;
        this.details.mode = this.mode = mode;
        this.details.speed = this.speed = speed;
        this.details.isAutoSentinel = mode === 'auto';
    }

    override async changeFanSpeed(speed: number): Promise<boolean> {
        if (!this.config.levels?.includes(speed)) return false;
        if (!await this.request('setLevel', { levelIdx: 0, levelType: 'wind', manualSpeedLevel: speed })) return false;
        this.details.manualSpeedLevel = this.setSpeedLevel = speed;
        this.updateMode('manual', speed);
        return true;
    }

    override async setMode(mode: string): Promise<boolean> {
        switch (mode.toLowerCase()) {
            case 'auto': return this.setAutoPreference(this.lastAutoType);
            case 'manual': {
                const level = this.details.manualSpeedLevel;
                return this.changeFanSpeed(this.config.levels?.includes(level) ? level : 1);
            }
            case 'sleep':
                if (!await this.request('setPurifierMode', { workMode: 'sleep' })) return false;
                this.updateMode('sleep', 0);
                return true;
            default: return false;
        }
    }

    override get autoPreferenceType(): string | null { return this.lastAutoType ?? null; }

    override async setAutoPreference(preference = 'odorShieldBalanced'): Promise<boolean> {
        const workMode = this.autoPreferences.find(p => p.toLowerCase() === preference.toLowerCase());
        if (!workMode || !await this.request('setPurifierMode', { workMode })) return false;
        this.lastAutoType = workMode;
        this.updateMode('auto', 0);
        return true;
    }

    override async setChildLock(enabled: boolean): Promise<boolean> {
        const { childLockAutoSwitch, childLockAutoSwitchTime } = this.details.childLockPreference ?? {};
        if (typeof enabled !== 'boolean' || ![0, 1].includes(childLockAutoSwitch) ||
            !Number.isInteger(childLockAutoSwitchTime)) return false;
        if (!await this.request('setChildLock', {
            childLockSwitch: Number(enabled), childLockAutoSwitch, childLockAutoSwitchTime
        })) return false;
        this.details.child_lock = enabled;
        return true;
    }

    override async setDisplay(enabled: boolean): Promise<boolean> {
        if (typeof enabled !== 'boolean') return false;
        const data: Record<string, number> = { screenSwitch: Number(enabled) };
        if (enabled) {
            const { screenOnType, screenStartTime, screenEndTime } = this.details.screenPreference ?? {};
            if (![1, 2].includes(screenOnType)) return false;
            data.screenOnType = screenOnType;
            if (screenOnType === 2) {
                if (!Number.isInteger(screenStartTime) || !Number.isInteger(screenEndTime)) return false;
                Object.assign(data, { screenStartTime, screenEndTime });
            }
        }
        if (!await this.request('setDisplay', data)) return false;
        this.details.screen_switch = enabled;
        this.details.screen_status = this.details.screenStatus = enabled ? 'on' : 'off';
        return true;
    }

    override async setTimer(hours: number): Promise<boolean> {
        const total = hours * 3600;
        if (!Number.isSafeInteger(total) || total <= 0) return false;
        const result = await this.request('addTimerV2', { startAct: [{ type: 'powerSwitch', num: 0, act: 0 }], total });
        if (!result) return false;
        this.timerId = result.id ?? 1;
        this.timer = { duration: total, action: 'off' };
        return true;
    }

    override async clearTimer(): Promise<boolean> {
        if (!await this.request('delTimerV2', { id: this.timerId })) return false;
        this.timer = null;
        this.timerId = 1;
        return true;
    }

    override async setLightDetection(): Promise<boolean> { return false; }
}
