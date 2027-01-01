import { AirFryerChamber, AirFryerCookStatus, AirFryerFeatures, AirFryerSyncType } from '../../core/const';
import type { AirFryerPresetRecipe } from '../../core/deviceMap';
import { isNil, type Json } from '../../core/util';
import { VeSyncFryer, type FryerChamberModesOptions, type FryerRecipeOptions, type FryerSetModeOptions, type FryerState } from './base';
import { BYPASSV2_SUB_DEVICE_PAYLOAD, show, toChamber, toSyncType, type AirFryerRecipeInput } from './const';
import { FryerDualMultiStatusResult, buildCookConfig, type FryerDualChamberStatusItem, type FryerDualCookConfig, type FryerDualStartCookData } from './models';

const S = AirFryerCookStatus;
const C = AirFryerChamber;
const F = AirFryerFeatures;

/** Stop a held chamber's countdown while the other chamber is not cooking. */
function pauseHeldChamber(held: FryerState, other: FryerState): void {
  if (held.cookStatus === S.HOLD && other.cookStatus !== S.COOKING) held.lastTimestamp = null;
}

/**
 * Cosori dual-chamber fryers: CAF-TF101S, CAF-TF102S and CAF-DC111S. No preheat and no temperature
 * reading. BOTH sends the same settings to both chambers in Sync mode.
 */
export class VeSyncDualAirFryer extends VeSyncFryer {
  override get capabilities(): Readonly<Record<string, boolean>> {
    return { ...super.capabilities, resumable: this.hasFeature(F.RESUMABLE) };
  }

  private send(name: string, method: string, data: Json | null = null): Promise<boolean> {
    return this.commandV2(name, method, data, { payloadUpdate: { ...BYPASSV2_SUB_DEVICE_PAYLOAD } });
  }

  private setReportedSync(value: boolean): void {
    this.stateChamber1.syncChambers = value;
    this.stateChamber2.syncChambers = value;
  }

  private setReportedWorkChamber(value: AirFryerChamber | null): void {
    this.stateChamber1.workChamber = value;
    this.stateChamber2.workChamber = value;
  }

  async getDetails(): Promise<void> {
    const resp = await this.callBypassV2('getAirfryerMultiStatus', null, { payloadUpdate: { ...BYPASSV2_SUB_DEVICE_PAYLOAD } });
    const r = this.bypassV2Model<FryerDualMultiStatusResult>('getDetails', resp, FryerDualMultiStatusResult);

    // Response processing only updates chamber 1.
    this.stateChamber2.lastUpdateTs = this.stateChamber1.lastUpdateTs;
    this.stateChamber2.connectionStatus = this.stateChamber1.connectionStatus;
    if (r === null) return;

    if (r.tempUnit !== null) this.tempUnit = r.tempUnit;

    this.setReportedSync(r.syncType === AirFryerSyncType.SYNC);
    const work = toChamber(r.workChamber);
    if (work === null && r.workChamber !== 0) this.log.debug(`${this.deviceName}: Unknown workChamber ${r.workChamber}`);
    this.setReportedWorkChamber(work);

    const updated = new Set<AirFryerChamber>();
    for (const item of r.statusList) {
      const ch = this.applyChamberStatus(item);
      if (ch !== null) updated.add(ch);
    }
    // Chambers missing from the response are idle. A whole-basket cook is one chamber 3 item.
    if (!updated.has(C.CHAMBER_1) && !updated.has(C.WHOLE)) this.stateChamber1.setStandby();
    if (!updated.has(C.CHAMBER_2)) this.stateChamber2.setStandby();

    pauseHeldChamber(this.stateChamber1, this.stateChamber2);
    pauseHeldChamber(this.stateChamber2, this.stateChamber1);
  }

  private applyChamberStatus(item: FryerDualChamberStatusItem): AirFryerChamber | null {
    const state = this.getChamberState(item.chamber);
    if (state === null) {
      this.log.warn(`${this.deviceName}: Unknown chamber ${item.chamber} in status`);
      return null;
    }
    // An unknown status keeps the chamber's last state but still counts as reported.
    const cookStatus = this.mapStatus(item.cookStatus, ` for chamber ${item.chamber}`);
    if (cookStatus !== null) {
      if (item.cookStatus === S.STANDBY) state.setStandby();
      else {
        state.setState({
          cookStatus,
          cookTime: item.cookSetTime,
          cookLastTime: item.currentRemainingTime,
          cookTemp: item.cookTemp,
          cookMode: item.mode,
          recipe: item.recipeName || null,
          totalLastTime: item.totalTimeRemaining,
        });
      }
    }
    return item.chamber as AirFryerChamber;
  }

  override async end(chamber: number = C.CHAMBER_1): Promise<boolean> {
    let member = this.validateChamber(chamber);
    if (member === null) return false;
    if (member === C.CHAMBER_1 && this.workChamber === C.WHOLE) {
      this.log.debug(`${this.deviceName} is cooking in the whole basket; ending WHOLE`);
      member = C.WHOLE;
    }
    if (this.syncChambers && (member === C.CHAMBER_1 || member === C.CHAMBER_2)) {
      this.log.debug(`${this.deviceName} is in Sync mode; end(${member}) ends one chamber, pass AirFryerChamber.BOTH to end both`);
    }
    if (!(await this.send('end', 'endCook', { chamber: member }))) return false;

    if (member === C.BOTH) {
      this.stateChamber1.setStandby();
      this.stateChamber2.setStandby();
      this.setReportedSync(false);
    } else {
      this.chamberState(member).setStandby();
    }
    if (member === C.WHOLE || member === C.BOTH) this.setReportedWorkChamber(null);
    return true;
  }

  private async pauseOrResume(chamber: number, method: string, name: string): Promise<FryerState[] | null> {
    const member = this.validateChamber(chamber);
    if (member === null) return null;
    if (!this.hasFeature(F.RESUMABLE)) {
      this.unsupported(name);
      return null;
    }
    if (member === C.WHOLE) {
      this.log.info(`${this.deviceName}: ${name} is not supported for the whole basket`);
      return null;
    }
    if (!(await this.send(name, method, { chamber: member }))) return null;
    return member === C.BOTH ? [this.stateChamber1, this.stateChamber2] : [this.chamberState(member)];
  }

  override async stop(chamber: number = C.CHAMBER_1): Promise<boolean> {
    const states = await this.pauseOrResume(chamber, 'pauseWork', 'stop');
    if (states === null) return false;
    for (const state of states) {
      if (state.isInCookMode && state.cookStatus !== S.READY) state.setCookStopState();
    }
    return true;
  }

  override async resume(chamber: number = C.CHAMBER_1): Promise<boolean> {
    const states = await this.pauseOrResume(chamber, 'resumeWork', 'resume');
    if (states === null) return false;
    for (const state of states) {
      if (state.cookStatus === S.COOK_STOP) state.setCookResumeState();
    }
    return true;
  }

  private buildCookConfigs(recipe: AirFryerPresetRecipe, chamber: AirFryerChamber): FryerDualCookConfig[] | null {
    const base = {
      cookSetTime: this.convertTimeForApi(recipe.cookTime),
      cookTemp: recipe.targetTemp,
      mode: recipe.cookMode,
      recipeId: recipe.recipeId,
      recipeName: recipe.recipeName,
      recipeType: recipe.recipeType,
      shakeTime: this.hasFeature(F.COOK_CONFIG_SHAKE_TIME) ? 0 : null,
    };
    const configs: FryerDualCookConfig[] = [];
    for (const ch of chamber === C.BOTH ? [C.CHAMBER_1, C.CHAMBER_2] : [chamber]) {
      const config = buildCookConfig({ ...base, chamber: ch });
      if (config === null) {
        this.invalid('Recipe id, name or type is invalid');
        return null;
      }
      configs.push(config);
    }
    return configs;
  }

  override async setModeFromRecipe(recipe: AirFryerRecipeInput, opts: FryerRecipeOptions = {}): Promise<boolean> {
    const start = this.startOptions(opts);
    if (start === null) return false;
    const member = this.validateChamber(this.chamberOption(start.opts));
    if (member === null) return false;
    const prepared = this.prepareRecipe(recipe);
    if (prepared === null) return false;
    const configs = this.buildCookConfigs(prepared, member);
    if (configs === null) return false;
    return this.startCookConfigs(configs, member, member === C.BOTH ? AirFryerSyncType.SYNC : AirFryerSyncType.OFF, start.readyStart);
  }

  private async startCookConfigs(configs: FryerDualCookConfig[], chamber: AirFryerChamber, syncType: AirFryerSyncType, readyStart: boolean): Promise<boolean> {
    const data: FryerDualStartCookData = {
      accountId: this.manager.accountId,
      cookConfigs: configs,
      // false starts at once; true waits for the start button.
      readyStart,
      syncType,
      tempUnit: this.tempUnit,
      workChamber: chamber,
    };
    if (!(await this.send('setModeFromRecipe', 'startMultiCook', data))) return false;

    this.setReportedSync(syncType === AirFryerSyncType.SYNC);
    if (chamber === C.WHOLE) this.setReportedWorkChamber(C.WHOLE);
    else if (this.workChamber === C.WHOLE) this.setReportedWorkChamber(null);

    // In a Sync cook with different times the shorter chamber waits so both finish together.
    const longest = Math.max(...configs.map((c) => c.cookSetTime));
    const separateTimes = syncType === AirFryerSyncType.SYNC && configs.some((c) => c.cookSetTime !== longest);
    for (const config of configs) {
      const waitTime = separateTimes ? longest - config.cookSetTime : 0;
      let cookStatus: AirFryerCookStatus = S.COOKING;
      if (readyStart) cookStatus = S.READY;
      else if (waitTime) cookStatus = S.HOLD;
      this.chamberState(config.chamber as AirFryerChamber).setState({
        cookStatus,
        cookTime: config.cookSetTime,
        cookLastTime: cookStatus === S.HOLD ? waitTime : config.cookSetTime,
        totalLastTime: separateTimes ? longest : null,
        cookTemp: config.cookTemp,
        cookMode: config.mode,
        recipe: config.recipeName,
      });
    }
    return true;
  }

  override async setChamberModes(
    chamber1: AirFryerRecipeInput, chamber2: AirFryerRecipeInput | null = null, opts: FryerChamberModesOptions = {},
  ): Promise<boolean> {
    if (!this.hasFeature(F.CHAMBER_MODES)) return super.setChamberModes(chamber1, chamber2, opts);
    const start = this.chamberModesOptions(opts);
    if (start === null) return false;
    const rawSync = start.opts.syncType === undefined ? AirFryerSyncType.SYNC : start.opts.syncType;
    const syncType = toSyncType(rawSync);
    if (syncType === null) return this.invalid(`Invalid chamber sync type ${show(rawSync)}`);
    if (isNil(chamber2) !== (syncType === AirFryerSyncType.MATCH)) return this.invalid('Invalid chamber recipe combination');
    const first = this.prepareRecipe(chamber1);
    if (first === null) return false;
    const second = isNil(chamber2) ? first : this.prepareRecipe(chamber2);
    if (second === null) return false;
    const a = this.buildCookConfigs(first, C.CHAMBER_1);
    const b = a && this.buildCookConfigs(second, C.CHAMBER_2);
    if (a === null || b === null) return false;
    return this.startCookConfigs([...a, ...b], C.BOTH, syncType, start.readyStart);
  }

  override async quitSync(): Promise<boolean> {
    if (!this.hasFeature(F.CHAMBER_MODES)) return super.quitSync();
    if (!(await this.send('quitSync', 'quitSyncFinish'))) return false;
    this.setReportedSync(false);
    return true;
  }

  /** `preheatTime` is ignored: these fryers have no preheat. */
  override async setMode(cookTime: number, cookTemp: number, opts: FryerSetModeOptions = {}): Promise<boolean> {
    return this.startMode(cookTime, cookTemp, opts, false);
  }
}
