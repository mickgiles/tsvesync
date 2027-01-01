import { isValidHsv, isValidRgb, pyRound, toFloat } from './util';

export interface RGB { red: number; green: number; blue: number }
/** hue 0-360, saturation 0-100, value 0-100. */
export interface HSV { hue: number; saturation: number; value: number }

export const rgb = (red: number, green: number, blue: number): RGB => ({ red: Math.trunc(red), green: Math.trunc(green), blue: Math.trunc(blue) });
export const hsv = (hue: number, saturation: number, value: number): HSV => ({ hue: Math.trunc(hue), saturation: Math.trunc(saturation), value: Math.trunc(value) });

/** colorsys.rgb_to_hsv, all components 0-1. */
export function rgbToHsvUnit(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (min === max) return [0, 0, max];
  const range = max - min;
  const s = range / max;
  const rc = (max - r) / range, gc = (max - g) / range, bc = (max - b) / range;
  let h = r === max ? bc - gc : g === max ? 2 + rc - bc : 4 + gc - rc;
  h = (h / 6) % 1;
  if (h < 0) h += 1;
  return [h, s, max];
}

/** colorsys.hsv_to_rgb, all components 0-1. */
export function hsvToRgbUnit(h: number, s: number, v: number): [number, number, number] {
  if (s === 0) return [v, v, v];
  const i = Math.trunc(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s), q = v * (1 - s * f), t = v * (1 - s * (1 - f));
  const table: [number, number, number][] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]];
  return table[((i % 6) + 6) % 6];
}

export function hsvToRgb(hue: number, saturation: number, value: number): RGB {
  const [r, g, b] = hsvToRgbUnit(hue / 360, saturation / 100, value / 100).map((c) => pyRound(c * 255));
  return rgb(r, g, b);
}

export function rgbToHsv(red: number, green: number, blue: number): HSV {
  const [h, s, v] = rgbToHsvUnit(red / 255, green / 255, blue / 255);
  return hsv(pyRound(h * 360, 2), pyRound(s * 100, 2), pyRound(v * 100));
}

export class Color {
  readonly hsv: HSV;
  readonly rgb: RGB;

  constructor(color: HSV | RGB) {
    if ('hue' in color) {
      this.hsv = hsv(color.hue, color.saturation, color.value);
      this.rgb = hsvToRgb(this.hsv.hue, this.hsv.saturation, this.hsv.value);
    } else {
      this.rgb = rgb(color.red, color.green, color.blue);
      this.hsv = rgbToHsv(this.rgb.red, this.rgb.green, this.rgb.blue);
    }
  }

  static fromRgb(red: unknown, green: unknown, blue: unknown): Color | null {
    return isValidRgb(red, green, blue) ? new Color(rgb(toFloat(red)!, toFloat(green)!, toFloat(blue)!)) : null;
  }

  static fromHsv(hue: unknown, saturation: unknown, value: unknown): Color | null {
    return isValidHsv(hue, saturation, value) ? new Color(hsv(toFloat(hue)!, toFloat(saturation)!, toFloat(value)!)) : null;
  }

  toJSON(): { hsv: HSV; rgb: RGB } {
    return { hsv: { ...this.hsv }, rgb: { ...this.rgb } };
  }
}

const GRADIENT: [number, number, number][] = [
  [252, 50, 0], [255, 171, 2], [181, 255, 0], [2, 255, 120], [3, 200, 254], [0, 40, 255], [220, 0, 255], [254, 0, 60],
];

export function applyBrightnessToRgb(red: number, green: number, blue: number, brightness: number): [number, number, number] {
  if (Math.max(red, green, blue) === 0) return [0, 0, 0];
  const [h, s] = rgbToHsvUnit(red / 255, green / 255, blue / 255);
  const [r, g, b] = hsvToRgbUnit(h, s, brightness / 100).map((c) => pyRound(c * 255));
  return [r, g, b];
}

export const normalizeToFullBrightness = (red: number, green: number, blue: number): [number, number, number] =>
  applyBrightnessToRgb(red, green, blue, 100);

export function rgbToColorSliderLocation(red: number, green: number, blue: number): number {
  const segment = 100 / (GRADIENT.length - 1);
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < GRADIENT.length - 1; i++) {
    const [ax, ay, az] = GRADIENT[i];
    const [bx, by, bz] = GRADIENT[i + 1];
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = dx * dx + dy * dy + dz * dz;
    const frac = len === 0 ? 0 : Math.max(0, Math.min(1, ((red - ax) * dx + (green - ay) * dy + (blue - az) * dz) / len));
    const dist = (red - (ax + dx * frac)) ** 2 + (green - (ay + dy * frac)) ** 2 + (blue - (az + dz * frac)) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      best = i * segment + frac * segment;
    }
  }
  return pyRound(best);
}
