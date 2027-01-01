import { TemperatureUnits, toCelsius } from '../../core/const';

/**
 * State objects whose `temperature` is 0 only because the device reported no reading.
 * pyvesync stores 0 in that case; `temperatureCelsius` reports it as unknown.
 */
const missing = new WeakSet<object>();

/** Store a reading given in tenths of a degree Fahrenheit as whole degrees, as pyvesync does. */
export function storeFahrenheitTenths(state: { temperature: number | null }, tenths: number | null): void {
  state.temperature = Math.trunc((tenths || 0) / 10) || 0;
  if (tenths === null) missing.add(state);
  else missing.delete(state);
}

export function fahrenheitToCelsius(state: { temperature: number | null }): number | null {
  const t = state.temperature;
  if (typeof t !== 'number' || !Number.isFinite(t)) return null;
  if (t === 0 && missing.has(state)) return null;
  return toCelsius(t, TemperatureUnits.FAHRENHEIT);
}
