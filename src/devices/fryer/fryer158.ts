import { bypassHeaders, type DeviceDetails, type DeviceManager } from '../../core/base';
import { AirFryer158Command, AirFryerChamber, AirFryerCookStatus, BYPASS_V1_PATH, ConnectionStatus, TemperatureUnits } from '../../core/const';
import type { AirFryerMap, AirFryerPresetRecipe } from '../../core/deviceMap';
import { VeSyncError, parseErrorCode } from '../../core/errors';
import { hasKey, isDict, parseModel, type Json } from '../../core/util';
import { VeSyncFryer, type FryerRecipeOptions, type FryerSetModeOptions } from './base';
import { AIRFRYER_PID_MAP, tempUnitLabel, type AirFryerRecipeInput } from './const';
import { FRYER_158_REQUEST_KEYS, Fryer158RequestModel, Fryer158Result } from './models';

const S = AirFryerCookStatus;
const CMD = AirFryer158Command;
const EU_CONFIG_MODULE = 'WiFi_AirFryer_CS158-AF_EU';

/**
 * Cosori CS137/CS158 (bypass V1). The API counts whole minutes, so times are truncated to the minute.
 * `stop()`, `resume()` and `end()` pick the cook or preheat command from the last known state.
 */
export class VeSyncAirFryer158 extends VeSyncFryer {
  constructor(details: DeviceDetails, manager: DeviceManager, config: AirFryerMap) {
    super(details, manager, config);
    if (!hasKey(AIRFRYER_PID_MAP, this.configModule)) {
      throw new VeSyncError(`Report this error as an issue - ${this.configModule} not found in PID map for ${this.deviceType}`);
    }
    // The shared device map entry says Fahrenheit, and an idle fryer reports no unit. EU units cook in Celsius.
    if (this.configModule === EU_CONFIG_MODULE) this.tempUnit = TemperatureUnits.CELSIUS;
  }

  override get capabilities(): Readonly<Record<string, boolean>> {
    return { ...super.capabilities, currentTemp: true };
  }

  /** Null when a required field, such as uuid, is missing. */
  protected build158Request(jsonCmd: Json): Json | null {
    const body = { ...this.requestBody(FRYER_158_REQUEST_KEYS), method: 'bypass', pid: this.pid, jsonCmd };
    return parseModel(Fryer158RequestModel, body);
  }

  private async call158Api(request: Json): Promise<Json | null> {
    const [resp] = await this.manager.callApi(BYPASS_V1_PATH + 'bypass', 'post', request, bypassHeaders());
    return resp;
  }

  private unbuildable(name: string): null {
    this.log.warn(`${this.deviceName}: Cannot build the ${name} request; a required device field such as uuid is missing`);
    return this.markInvalid(name, `Cannot build the ${name} request`);
  }

  private async send158(name: string, jsonCmd: Json): Promise<boolean> {
    const request = this.build158Request(jsonCmd);
    if (request === null) return this.unbuildable(name) ?? false;
    return this.processResponse(name, await this.call158Api(request)) !== null;
  }

  private buildBaseRequest(cookSetTime: number, recipe: AirFryerPresetRecipe, readyStart: boolean): Json {
    return {
      cookSetTime,
      recipeId: recipe.recipeId ?? null,
      customRecipe: recipe.recipeName ?? null,
      mode: recipe.cookMode,
      recipeType: recipe.recipeType ?? null,
      accountId: this.manager.accountId,
      tempUnit: tempUnitLabel(this.tempUnit),
      // false starts at once; true waits for the start button.
      readyStart,
    };
  }

  async getDetails(): Promise<void> {
    const request = this.build158Request({ getStatus: 'status' });
    if (request === null) {
      this.unbuildable('getDetails');
      return;
    }
    const resp = await this.call158Api(request);

    // As upstream, these two cases bypass processResponse, so lastUpdateTs is left alone.
    if (!isDict(resp) || !isDict(resp.result)) {
      if (!isDict(resp) || !('result' in resp)) this.state.connectionStatus = ConnectionStatus.OFFLINE;
      const info = isDict(resp) ? parseErrorCode(resp) : null;
      if (info && info.code !== 0) {
        this.lastResponse = { ...info, responseData: resp };
        if (!info.deviceOnline) this.state.connectionStatus = ConnectionStatus.OFFLINE;
      }
      else this.markInvalid('getDetails', 'No result in getDetails response');
      return;
    }

    const model = this.bypassV1Model<Fryer158Result>('getDetails', resp, Fryer158Result);
    if (model === null) return;
    const r = model.returnStatus;
    const cookStatus = this.mapStatus(r.cookStatus);
    if (cookStatus === null) return;
    if (r.tempUnit !== null) this.tempUnit = r.tempUnit;
    if (r.preheatSetTime !== null && r.cookSetTime === null && r.cookLastTime === null) {
      // Preheat statuses report no cook time, so drop the last program's.
      this.state.cookSetTime = null;
      this.state.cookLastTime = null;
    }
    this.state.setState({
      cookStatus,
      cookTime: r.cookSetTime,
      cookLastTime: r.cookLastTime,
      // Preheat states report targetTemp only.
      cookTemp: r.cookSetTemp ?? r.targetTemp,
      cookMode: r.mode,
      preheatSetTime: r.preheatSetTime,
      preheatLastTime: r.preheatLastTime,
      currentTemp: r.currentTemp ?? r.curentTemp,
      recipe: r.customRecipe,
    });
  }

  private sendPhaseCommand(name: string, command: AirFryer158Command, preheat: boolean): Promise<boolean> {
    return this.send158(name, preheat ? { preheat: { preheatStatus: command } } : { cookMode: { cookStatus: command } });
  }

  override async end(chamber: number = AirFryerChamber.CHAMBER_1): Promise<boolean> {
    if (this.validateChamber(chamber) === null) return false;
    let preheat: boolean;
    if (this.state.isInCookMode) preheat = false;
    else if (this.state.isInPreheatMode) preheat = true;
    else {
      this.log.debug(`${this.deviceName}: Cannot end as it is not cooking or preheating`);
      return false;
    }
    if (!(await this.sendPhaseCommand('end', CMD.END, preheat))) return false;
    this.state.setStandby();
    return true;
  }

  override async stop(chamber: number = AirFryerChamber.CHAMBER_1): Promise<boolean> {
    if (this.validateChamber(chamber) === null) return false;
    const preheat = this.state.isInPreheatMode;
    if (!(await this.sendPhaseCommand('stop', CMD.STOP, preheat))) return false;
    if (preheat) this.state.setPreheatStopState();
    else this.state.setCookStopState();
    return true;
  }

  override async resume(chamber: number = AirFryerChamber.CHAMBER_1): Promise<boolean> {
    if (this.validateChamber(chamber) === null) return false;
    const preheat = this.state.isInPreheatMode;
    if (!(await this.sendPhaseCommand('resume', preheat ? CMD.HEATING : CMD.COOKING, preheat))) return false;
    if (preheat) this.state.setPreheatResumeState();
    else this.state.setCookResumeState();
    return true;
  }

  override async setModeFromRecipe(recipe: AirFryerRecipeInput, opts: FryerRecipeOptions = {}): Promise<boolean> {
    const start = this.startOptions(opts);
    if (start === null) return false;
    if (this.validateChamber(this.chamberOption(start.opts)) === null) return false;
    const prepared = this.prepareRecipe(recipe);
    if (prepared === null) return false;
    const { readyStart } = start;
    const cookTime = this.convertTimeForApi(prepared.cookTime);
    const preheatTime = prepared.preheatTime === null ? null : this.convertTimeForApi(prepared.preheatTime);
    const base = this.buildBaseRequest(cookTime, prepared, readyStart);

    // With readyStart this fryer has no ready status: it waits as cookStop or preheatStop.
    let cookStatus: AirFryerCookStatus;
    let cmd: Json;
    if (preheatTime !== null && preheatTime > 0) {
      cookStatus = readyStart ? S.PREHEAT_STOP : S.HEATING;
      cmd = { preheat: { ...base, targetTemp: prepared.targetTemp, preheatSetTime: preheatTime, preheatStatus: CMD.HEATING } };
    } else {
      cookStatus = readyStart ? S.COOK_STOP : S.COOKING;
      cmd = { cookMode: { ...base, appointmentTs: 0, cookSetTemp: prepared.targetTemp, cookStatus: CMD.COOKING } };
    }
    if (!(await this.send158('setModeFromRecipe', cmd))) return false;
    // The waiting preheat reports no cook time, so clear what the last program left.
    if (cookStatus === S.PREHEAT_STOP) this.state.setStandby();
    this.state.setState({
      cookStatus,
      cookTime,
      cookLastTime: cookTime,
      cookTemp: prepared.targetTemp,
      cookMode: prepared.cookMode,
      preheatSetTime: preheatTime,
      preheatLastTime: preheatTime,
    });
    return true;
  }

  override async setMode(cookTime: number, cookTemp: number, opts: FryerSetModeOptions = {}): Promise<boolean> {
    return this.startMode(cookTime, cookTemp, opts);
  }

  override async cookFromPreheat(chamber: number = AirFryerChamber.CHAMBER_1): Promise<boolean> {
    if (this.validateChamber(chamber) === null) return false;
    if (this.state.cookStatus !== S.PREHEAT_END) {
      this.log.debug(`${this.deviceName}: Cannot start cook from preheat`);
      return false;
    }
    const cmd = {
      cookMode: { mode: this.state.cookMode, accountId: this.manager.accountId, cookStatus: CMD.COOKING, tempUnit: tempUnitLabel(this.tempUnit) },
    };
    if (!(await this.send158('cookFromPreheat', cmd))) return false;
    this.state.setState({ cookStatus: S.COOKING });
    return true;
  }
}
