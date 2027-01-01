import { EvaporativeHumidifier, NO_CAPABILITIES } from './modern-common';
import { Superior6000SResult, type Superior6000SStatus } from './modern-models';

/**
 * Levoit Superior 6000S (LEH-S601S, LEH-S602S).
 * `state.timer` mirrors a countdown started elsewhere, but there are no timer commands.
 */
export class VeSyncSuperior6000S extends EvaporativeHumidifier {
  override get capabilities(): Readonly<Record<string, boolean>> {
    return {
      ...super.capabilities,
      ...NO_CAPABILITIES,
      display: true,
      childLock: true,
      autoStop: true,
      dryingMode: true,
      filterLife: true,
      temperature: true,
      timer: false,
    };
  }

  override async getDetails(): Promise<void> {
    const r = await this.readStatus<Superior6000SStatus>(Superior6000SResult);
    if (!r) return;
    // On this model `screenState` is what the VeSync app shows, so both display fields use it.
    this.applyEvaporativeStatus(r, r.screenState);
    this.applyStatusTimer(r.timerRemain);
  }
}
