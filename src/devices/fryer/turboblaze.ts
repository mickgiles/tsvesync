import type { BypassV2Options, DeviceDetails, DeviceManager } from '../../core/base';
import { AirFryerChamber, AirFryerCookStatus, TemperatureUnits, toFahrenheit } from '../../core/const';
import type { AirFryerMap, AirFryerPresetRecipe } from '../../core/deviceMap';
import { VeSyncError } from '../../core/errors';
import { parseModel, type Json } from '../../core/util';
import { VeSyncFryer, type FryerRecipeOptions, type FryerSetModeOptions } from './base';
import { AIRFRYER_CS358_CONFIG_MODULE, BYPASSV2_SUB_DEVICE_PAYLOAD, roundWhole, type AirFryerRecipeInput } from './const';
import { FryerDualBlazeRequestData, FryerTurboBlazeDetailResult, FryerTurboBlazeRequestData } from './models';

const S = AirFryerCookStatus;

/**
 * Cosori TurboBlaze CAF-DC601S (bypassV2). No preheat length is sent: a preheat time above 0 only
 * turns preheat on. The reported current temperature is always Celsius and is converted here.
 */
export class VeSyncTurboBlazeFryer extends VeSyncFryer {
  override get capabilities(): Readonly<Record<string, boolean>> {
    return { ...super.capabilities, currentTemp: true };
  }

  /** Extra payload keys sent on every request. */
  protected payloadOptions(): BypassV2Options {
    return {};
  }

  protected cookRequestDict(recipe: AirFryerPresetRecipe, readyStart: boolean): Json {
    const preheat = recipe.preheatTime !== null && recipe.preheatTime > 0;
    return {
      accountId: this.manager.accountId,
      hasPreheat: preheat ? 1 : 0,
      hasWarm: false,
      mode: recipe.cookMode,
      // false starts at once; true waits for the start button.
      readyStart,
      recipeId: recipe.recipeId,
      recipeName: recipe.recipeName,
      recipeType: recipe.recipeType,
      tempUnit: this.tempUnit,
      startAct: {
        cookSetTime: this.convertTimeForApi(recipe.cookTime),
        cookTemp: recipe.targetTemp,
        preheatTemp: recipe.preheatTime ? recipe.targetTemp : 0,
        shakeTime: 0,
      },
    };
  }

  protected buildCookRequest(recipe: AirFryerPresetRecipe, readyStart: boolean): FryerTurboBlazeRequestData | FryerDualBlazeRequestData | null {
    return parseModel<FryerTurboBlazeRequestData>(FryerTurboBlazeRequestData, this.cookRequestDict(recipe, readyStart));
  }

  protected currentTempFromApi(currentTemp: number): number {
    return this.tempUnit === TemperatureUnits.FAHRENHEIT ? roundWhole(toFahrenheit(currentTemp, TemperatureUnits.CELSIUS)) : currentTemp;
  }

  protected setStandbyState(_result: FryerTurboBlazeDetailResult): void {
    this.state.setStandby();
  }

  async getDetails(): Promise<void> {
    const resp = await this.callBypassV2('getAirfryerStatus', null, this.payloadOptions());
    const r = this.bypassV2Model<FryerTurboBlazeDetailResult>('getDetails', resp, FryerTurboBlazeDetailResult);
    if (r === null) return;

    // Standby responses report the unit too.
    if (r.tempUnit) this.tempUnit = r.tempUnit;

    if (r.cookStatus === S.STANDBY || r.stepArray.length === 0) {
      this.setStandbyState(r);
      return;
    }
    const cookStatus = this.mapStatus(r.cookStatus);
    if (cookStatus === null) return;
    if (!(r.stepIndex >= 0 && r.stepIndex < r.stepArray.length)) {
      this.unreadableStatus(`stepIndex ${r.stepIndex} out of range for ${r.stepArray.length} steps`);
      return;
    }
    const step = r.stepArray[r.stepIndex];
    this.stateChamber1.setState({
      cookStatus,
      cookTime: step.cookSetTime,
      cookLastTime: step.cookLastTime,
      cookTemp: step.cookTemp,
      cookMode: step.mode,
      // preheatSetTime is 0 when the cook has no preheat step.
      preheatSetTime: r.preheatSetTime || null,
      preheatLastTime: r.preheatLastTime,
      currentTemp: this.currentTempFromApi(r.currentTemp),
      recipe: step.recipeName || null,
      totalLastTime: r.totalTimeRemaining,
    });
  }

  override async end(chamber: number = AirFryerChamber.CHAMBER_1): Promise<boolean> {
    if (this.validateChamber(chamber) === null) return false;
    if (!(await this.commandV2('end', 'endCook', null, this.payloadOptions()))) return false;
    this.state.setStandby();
    return true;
  }

  override async setModeFromRecipe(recipe: AirFryerRecipeInput, opts: FryerRecipeOptions = {}): Promise<boolean> {
    const start = this.startOptions(opts);
    if (start === null) return false;
    if (this.validateChamber(this.chamberOption(start.opts)) === null) return false;
    const prepared = this.prepareRecipe(recipe);
    if (prepared === null) return false;
    const data = this.buildCookRequest(prepared, start.readyStart);
    if (data === null) return this.invalid('Recipe id, name or type is invalid');
    if (!(await this.commandV2('setModeFromRecipe', 'startCook', data, this.payloadOptions()))) return false;

    const cookTime = this.convertTimeForApi(prepared.cookTime);
    const preheatTime = prepared.preheatTime ? this.convertTimeForApi(prepared.preheatTime) : null;
    let cookStatus: AirFryerCookStatus = S.COOKING;
    if (start.readyStart) cookStatus = S.READY;
    else if (preheatTime) cookStatus = S.HEATING;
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
}

/** Cosori Dual Blaze CAF-P583S-KUS. No preheat; keeps the sensor reading in standby. */
export class VeSyncDualBlazeFryer extends VeSyncTurboBlazeFryer {
  protected override payloadOptions(): BypassV2Options {
    return { payloadUpdate: { ...BYPASSV2_SUB_DEVICE_PAYLOAD } };
  }

  protected override setStandbyState(result: FryerTurboBlazeDetailResult): void {
    this.state.setStandby();
    this.state.currentTemp = this.currentTempFromApi(result.currentTemp);
  }

  protected override buildCookRequest(recipe: AirFryerPresetRecipe, readyStart: boolean): FryerTurboBlazeRequestData | FryerDualBlazeRequestData | null {
    const { accountId, ...rest } = this.cookRequestDict(recipe, readyStart);
    return parseModel<FryerDualBlazeRequestData>(FryerDualBlazeRequestData, { ...rest, accountID: accountId, hasLinkage: false });
  }
}

/** Cosori Dual Blaze CAF-P583S-KEU. Rejects `accountID`, so it sends `accountId` like the TurboBlaze. */
export class VeSyncDualBlazeFryerEU extends VeSyncDualBlazeFryer {
  protected override buildCookRequest(recipe: AirFryerPresetRecipe, readyStart: boolean): FryerTurboBlazeRequestData | null {
    return parseModel<FryerTurboBlazeRequestData>(FryerTurboBlazeRequestData, { ...this.cookRequestDict(recipe, readyStart), hasLinkage: false });
  }
}

/** Cosori CS358-AF (US only). Always sends the mode's own recipe id, name and type. */
export class VeSyncAirFryer358 extends VeSyncTurboBlazeFryer {
  constructor(details: DeviceDetails, manager: DeviceManager, config: AirFryerMap) {
    super(details, manager, config);
    if (this.configModule !== AIRFRYER_CS358_CONFIG_MODULE) {
      throw new VeSyncError(`Report this error as an issue - ${this.configModule} is not a supported config module for ${this.deviceType}`);
    }
  }

  override get capabilities(): Readonly<Record<string, boolean>> {
    return { ...super.capabilities, currentTemp: false };
  }

  protected override prepareRecipe(recipe: AirFryerRecipeInput): AirFryerPresetRecipe | null {
    const prepared = super.prepareRecipe(recipe);
    if (prepared === null) return null;
    const mode = this.getCookMode(recipe.cookMode)!;
    return { ...prepared, recipeId: mode.recipeId, recipeName: mode.recipeName, recipeType: mode.recipeType };
  }

  override async getDetails(): Promise<void> {
    await super.getDetails();
    // currentTemp is 0 in every captured CS358 poll; it is not a reading.
    this.state.currentTemp = null;
  }

  override async cookFromPreheat(chamber: number = AirFryerChamber.CHAMBER_1): Promise<boolean> {
    if (this.validateChamber(chamber) === null) return false;
    if (this.state.cookStatus !== S.PREHEAT_END) {
      this.log.debug(`${this.deviceName}: Cannot start cook from preheat`);
      return false;
    }
    if (!(await this.commandV2('cookFromPreheat', 'preheatCook', null, this.payloadOptions()))) return false;
    this.state.setState({ cookStatus: S.COOKING });
    return true;
  }
}
