import { isNil, nullable, opt, parseModel, type Schema } from '../../core/util';

// Schemas mirroring pyvesync's models/fryer_models.py. Keys keep their wire names.
// The Fryer158Cook*/Fryer158Preheat* request models are unused upstream and left out.

type Opt<T> = T | null;

// ---- CS137/CS158 ----

/** Keys of Fryer158RequestModel, in wire order. Unlike bypass V1 it has `pid` and no deviceId or configModel. */
export const FRYER_158_REQUEST_KEYS = [
  'acceptLanguage', 'accountID', 'appVersion', 'cid', 'configModule', 'debugMode', 'method',
  'phoneBrand', 'phoneOS', 'traceId', 'timeZone', 'token', 'userCountryCode', 'uuid', 'pid', 'jsonCmd',
] as const;

export const Fryer158RequestModel: Schema = {
  acceptLanguage: 'str', accountID: 'str', appVersion: 'str', cid: 'str', configModule: 'str', debugMode: 'bool',
  method: 'str', phoneBrand: 'str', phoneOS: 'str', traceId: 'str', timeZone: 'str', token: 'str',
  userCountryCode: 'str', uuid: 'str', pid: 'str', jsonCmd: 'dict',
};

export interface Fryer158CookingReturnStatus {
  cookStatus: string;
  currentTemp: Opt<number>;
  cookSetTemp: Opt<number>;
  mode: Opt<string>;
  cookSetTime: Opt<number>;
  cookLastTime: Opt<number>;
  tempUnit: Opt<string>;
  preheatLastTime: Opt<number>;
  preheatSetTime: Opt<number>;
  targetTemp: Opt<number>;
  customRecipe: Opt<string>;
  /** The API misspells currentTemp; both spellings are accepted. */
  curentTemp: Opt<number>;
}
export const Fryer158CookingReturnStatus: Schema = {
  cookStatus: 'str', currentTemp: opt('int'), cookSetTemp: opt('int'), mode: opt('str'), cookSetTime: opt('int'),
  cookLastTime: opt('int'), tempUnit: opt('str'), preheatLastTime: opt('int'), preheatSetTime: opt('int'),
  targetTemp: opt('int'), customRecipe: opt('str'), curentTemp: opt('int'),
};

export interface Fryer158Result { returnStatus: Fryer158CookingReturnStatus }
export const Fryer158Result: Schema = { returnStatus: Fryer158CookingReturnStatus };

// ---- TurboBlaze, Dual Blaze, CS358 ----

export interface FryerTurboBlazeStepItem {
  cookSetTime: number;
  cookTemp: number;
  mode: string;
  cookLastTime: number;
  shakeTime: number;
  cookEndTime: number;
  recipeName: string;
  recipeId: number;
  recipeType: number;
}
export const FryerTurboBlazeStepItem: Schema = {
  cookSetTime: 'int', cookTemp: 'int', mode: 'str', cookLastTime: 'int', shakeTime: 'int', cookEndTime: 'int',
  recipeName: 'str', recipeId: 'int', recipeType: 'int',
};

export interface FryerTurboBlazeDetailResult {
  stepArray: FryerTurboBlazeStepItem[];
  cookMode: string;
  tempUnit: Opt<string>;
  stepIndex: number;
  cookStatus: string;
  preheatSetTime: number;
  preheatLastTime: number;
  preheatEndTime: number;
  preheatTemp: number;
  startTime: number;
  totalTimeRemaining: number;
  currentTemp: number;
  shakeStatus: number;
}
export const FryerTurboBlazeDetailResult: Schema = {
  stepArray: [FryerTurboBlazeStepItem], cookMode: 'str', tempUnit: nullable('str'), stepIndex: 'int', cookStatus: 'str',
  preheatSetTime: 'int', preheatLastTime: 'int', preheatEndTime: 'int', preheatTemp: 'int', startTime: 'int',
  totalTimeRemaining: 'int', currentTemp: 'int', shakeStatus: 'int',
};

export interface FryerTurboBlazeStartActItem { cookSetTime: number; cookTemp: number; preheatTemp: number; shakeTime: number }
export const FryerTurboBlazeStartActItem: Schema = {
  cookSetTime: 'int', cookTemp: 'int', preheatTemp: opt('int', 0), shakeTime: opt('int', 0),
};

interface StartCookFields {
  hasWarm: boolean;
  mode: string;
  readyStart: boolean;
  recipeId: number;
  recipeName: string;
  recipeType: number;
  tempUnit: string;
  startAct: FryerTurboBlazeStartActItem;
}
const START_COOK_FIELDS: Schema = {
  hasWarm: 'bool', mode: 'str', readyStart: 'bool', recipeId: 'int', recipeName: 'str', recipeType: 'int',
  tempUnit: 'str', startAct: FryerTurboBlazeStartActItem,
};

export interface FryerTurboBlazeRequestData extends StartCookFields { accountId: string; hasPreheat: number; hasLinkage: boolean }
export const FryerTurboBlazeRequestData: Schema = {
  accountId: 'str', ...START_COOK_FIELDS, hasPreheat: opt('int', 0), hasLinkage: opt('bool', false),
};

export interface FryerDualBlazeRequestData extends StartCookFields { accountID: string; hasLinkage: boolean; hasPreheat: number }
export const FryerDualBlazeRequestData: Schema = {
  accountID: 'str', hasLinkage: 'bool', ...START_COOK_FIELDS, hasPreheat: opt('int', 0),
};

// ---- Dual chamber ----

export interface FryerDualChamberStatusItem {
  cookStatus: string;
  chamber: number;
  cookSetTime: number;
  cookTemp: number;
  mode: string;
  currentRemainingTime: number;
  totalTimeRemaining: number;
  startTime: number;
  recipeType: number;
  recipeId: number;
  recipeName: string;
  upc: string;
  holdTime: number;
}
export const FryerDualChamberStatusItem: Schema = {
  cookStatus: 'str', chamber: 'int', cookSetTime: opt('int', 0), cookTemp: opt('int', 0), mode: opt('str', ''),
  currentRemainingTime: opt('int', 0), totalTimeRemaining: opt('int', 0), startTime: opt('int', 0),
  recipeType: opt('int', 3), recipeId: opt('int', 0), recipeName: opt('str', ''), upc: opt('str', ''), holdTime: opt('int', 0),
};

export interface FryerDualMultiStatusResult {
  statusList: FryerDualChamberStatusItem[];
  tempUnit: Opt<string>;
  syncType: number;
  workChamber: number;
}
export const FryerDualMultiStatusResult: Schema = {
  statusList: [FryerDualChamberStatusItem], tempUnit: opt('str'), syncType: opt('int', 0), workChamber: opt('int', 0),
};

/** `shakeTime` is left out of the request when unset. */
export interface FryerDualCookConfig {
  chamber: number;
  cookSetTime: number;
  cookTemp: number;
  mode: string;
  recipeId: number;
  recipeName: string;
  recipeType: number;
  shakeTime?: number;
}
export const FryerDualCookConfig: Schema = {
  chamber: 'int', cookSetTime: 'int', cookTemp: 'int', mode: 'str', recipeId: 'int', recipeName: 'str', recipeType: 'int',
  shakeTime: opt('int'),
};

export interface FryerDualStartCookData {
  accountId: string;
  cookConfigs: FryerDualCookConfig[];
  readyStart: boolean;
  syncType: number;
  tempUnit: string;
  workChamber: number;
}
export function buildCookConfig(data: unknown): FryerDualCookConfig | null {
  const c = parseModel<FryerDualCookConfig>(FryerDualCookConfig, data);
  if (c && isNil(c.shakeTime)) delete c.shakeTime;
  return c;
}
