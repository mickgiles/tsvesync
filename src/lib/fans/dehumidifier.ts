import { VeSyncAirBaseV2 } from './airBaseV2';
import { VeSync } from '../vesync';

/** Work modes the LDH-H251S accepts through `setWorkMode`. */
export const DEHUMIDIFIER_MODES = ['auto', 'ventilation'] as const;
export type DehumidifierMode = typeof DEHUMIDIFIER_MODES[number];

/** Target humidity bounds accepted by the device; values outside are rejected with code 11003000. */
export const DEHUMIDIFIER_HUMIDITY_RANGE = { min: 35, max: 70 } as const;

/**
 * Levoit smart dehumidifiers (LDH-H251S).
 *
 * These devices use the bypassV2 transport but their own command set:
 * status comes from `getDeHumidifierStatus`, the mode from `setWorkMode`,
 * and a manual fan level (`setLevel`) moves the device into ventilation mode.
 */
export class VeSyncDehumidifier extends VeSyncAirBaseV2 {
    constructor(details: Record<string, any>, manager: VeSync) {
        super(details, manager);
    }

    /** A successful cloud envelope can still contain a rejected device command. */
    protected override checkResponse(response: [any, number], method: string): boolean {
        if (!super.checkResponse(response, method)) return false;
        const result = response[0]?.result;
        if (!result || result.code !== 0) {
            this.logError(method, `Device error code ${result?.code ?? 'missing'}: ${result?.msg ?? 'Invalid device response'}`);
            return false;
        }
        return true;
    }

    private async request(method: string, data: Record<string, any> = {}): Promise<Record<string, any> | null> {
        const [head, body] = this.buildApiDict(method);
        body.payload.data = data;
        const response = await this.callApi('/cloud/v2/deviceManaged/bypassV2', 'post', body, head);
        if (!this.checkResponse(response, method)) return null;
        this.connectionStatus = 'online';
        return response[0].result.result ?? {};
    }

    async getDetails(): Promise<boolean> {
        const data = await this.request('getDeHumidifierStatus');
        if (!data || (data.powerSwitch !== 0 && data.powerSwitch !== 1)) {
            this.connectionStatus = 'offline';
            return false;
        }
        this.deviceStatus = data.powerSwitch === 1 ? 'on' : 'off';
        this.details = { ...data };
        return true;
    }

    /** The app can change these devices while they are reported offline in the device list. */
    override shouldPollDetailsWhenOffline(): boolean {
        return true;
    }

    async toggleSwitch(toggle: boolean): Promise<boolean> {
        if (typeof toggle !== 'boolean') return false;
        if (!await this.request('setSwitch', { powerSwitch: Number(toggle), switchIdx: 0 })) return false;
        this.deviceStatus = toggle ? 'on' : 'off';
        if (this.details.powerSwitch !== Number(toggle)) delete this.details.workState;
        this.details.powerSwitch = Number(toggle);
        return true;
    }

    async turnOn(): Promise<boolean> { return this.toggleSwitch(true); }
    async turnOff(): Promise<boolean> { return this.toggleSwitch(false); }

    async setMode(mode: string): Promise<boolean> {
        if (!DEHUMIDIFIER_MODES.includes(mode as DehumidifierMode)) return false;
        if (!await this.request('setWorkMode', { workMode: mode })) return false;
        if (this.mode !== mode) delete this.details.workState;
        this.details.workMode = mode;
        return true;
    }

    async autoMode(): Promise<boolean> { return this.setMode('auto'); }
    async ventilationMode(): Promise<boolean> { return this.setMode('ventilation'); }

    /** Setting a manual fan level switches the device to ventilation mode. */
    async changeFanSpeed(speed: number): Promise<boolean> {
        if (!Number.isInteger(speed) || !(this.config.levels ?? []).includes(speed)) return false;
        if (!await this.request('setLevel', { levelIdx: 0, levelType: 'wind', manualSpeedLevel: speed })) return false;
        this.details.manualSpeedLevel = speed;
        this.details.fanSpeedLevel = speed;
        delete this.details.workState;
        this.details.workMode = 'ventilation';
        return true;
    }

    /** Set the target relative humidity (percent). */
    async setHumidity(humidity: number): Promise<boolean> {
        const { min, max } = DEHUMIDIFIER_HUMIDITY_RANGE;
        if (!Number.isInteger(humidity) || humidity < min || humidity > max) return false;
        if (!await this.request('setTargetHumidity', { targetHumidity: humidity })) return false;
        this.details.targetHumidity = humidity;
        return true;
    }

    override async setDisplay(enabled: boolean): Promise<boolean> {
        if (typeof enabled !== 'boolean') return false;
        if (!await this.request('setDisplay', { screenSwitch: Number(enabled) })) return false;
        this.details.screenSwitch = Number(enabled);
        this.details.screenState = Number(enabled);
        return true;
    }

    override async setChildLock(enabled: boolean): Promise<boolean> {
        if (typeof enabled !== 'boolean') return false;
        if (!await this.request('setChildLock', { childLockSwitch: Number(enabled) })) return false;
        this.details.childLockSwitch = Number(enabled);
        return true;
    }

    override get mode(): string { return this.details.workMode ?? ''; }
    override get speed(): number { return this.details.fanSpeedLevel ?? 0; }
    // Preserve a real 0% reading. Missing telemetry must not trigger a filter alert or automation.
    override get humidity(): number { return this.details.humidity ?? Number.NaN; }
    get targetHumidity(): number { return this.details.targetHumidity ?? Number.NaN; }
    get humidityRange(): { min: number; max: number } { return { ...DEHUMIDIFIER_HUMIDITY_RANGE }; }
    override get childLock(): boolean { return this.details.childLockSwitch === 1; }
    override get screenStatus(): 'on' | 'off' { return this.displayEnabled ? 'on' : 'off'; }
    get displayEnabled(): boolean { return this.details.screenSwitch === 1; }
    override get filterLife(): number { return this.details.filterLifePercent ?? Number.NaN; }

    /** What the device is doing right now: `dehumidification`, `ventilation`, `onStandby`, ... */
    get workState(): string { return this.details.workState ?? ''; }
    /** True while the device is actively removing moisture. */
    get isDehumidifying(): boolean { return this.deviceStatus === 'on' && this.mode !== 'ventilation' && this.workState === 'dehumidification'; }
    get tankInPlace(): boolean { return this.details.tankInPlace === 1; }
    get errorCodes(): number[] { return Array.isArray(this.details.errorCodes) ? [...this.details.errorCodes] : []; }
}
