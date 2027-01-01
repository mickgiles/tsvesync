import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  Color, applyBrightnessToRgb, hsv, hsvToRgb, hsvToRgbUnit, normalizeToFullBrightness, rgb, rgbToColorSliderLocation,
  rgbToHsv, rgbToHsvUnit,
} from '../../src/core/colors';

const golden = JSON.parse(readFileSync(join(process.env.TSVESYNC_ROOT ?? process.cwd(), 'test/fixtures/shared/golden.json'), 'utf8'));
const G = golden.colors;

function each(cases: number[][], arity: number, fn: (...a: any[]) => number[], tol = 0) {
  assert.ok(cases.length > 0);
  for (const c of cases) {
    const got = fn(...c.slice(0, arity));
    const want = c.slice(arity);
    if (tol === 0) assert.deepEqual(got, want, `case ${c}`);
    else want.forEach((w, i) => assert.ok(Math.abs(got[i] - w) <= tol, `case ${c}: got ${got}`));
  }
}
const r3 = (c: { red: number; green: number; blue: number }) => [c.red, c.green, c.blue];
const h3 = (c: { hue: number; saturation: number; value: number }) => [c.hue, c.saturation, c.value];

describe('color conversions', () => {
  it('rgb and hsv truncate like pyvesync', () => {
    for (const [[r, g, b], want] of G.rgb) assert.deepEqual(rgb(r, g, b), want);
    for (const [[h, s, v], want] of G.hsv) assert.deepEqual(hsv(h, s, v), want);
  });
  it('rgbToHsvUnit matches colorsys', () => each(G.rgbToHsvUnit, 3, rgbToHsvUnit, 1e-12));
  it('hsvToRgbUnit matches colorsys', () => each(G.hsvToRgbUnit, 3, hsvToRgbUnit, 1e-12));
  it('rgbToHsv matches Color.rgb_to_hsv', () => each(G.rgbToHsv, 3, (r, g, b) => h3(rgbToHsv(r, g, b))));
  it('hsvToRgb matches Color.hsv_to_rgb', () => each(G.hsvToRgb, 3, (h, s, v) => r3(hsvToRgb(h, s, v))));
  it('converts the primaries', () => {
    assert.deepEqual(hsvToRgb(0, 100, 100), rgb(255, 0, 0));
    assert.deepEqual(hsvToRgb(360, 100, 100), rgb(255, 0, 0));
    assert.deepEqual(hsvToRgb(120, 100, 100), rgb(0, 255, 0));
    assert.deepEqual(rgbToHsv(0, 0, 255), hsv(240, 100, 100));
    assert.deepEqual(rgbToHsv(255, 255, 255), hsv(0, 0, 100));
  });
});

describe('Color', () => {
  it('fromRgb matches Color.from_rgb', () => {
    for (const [[r, g, b], want] of G.fromRgb) assert.deepEqual(Color.fromRgb(r, g, b)?.toJSON() ?? null, want, `${[r, g, b]}`);
  });
  it('fromHsv matches Color.from_hsv', () => {
    for (const [[h, s, v], want] of G.fromHsv) assert.deepEqual(Color.fromHsv(h, s, v)?.toJSON() ?? null, want, `${[h, s, v]}`);
  });
  it('constructs from either form', () => {
    const a = new Color({ red: 255, green: 0, blue: 0 });
    const b = new Color({ hue: 0, saturation: 100, value: 100 });
    assert.deepEqual(a.toJSON(), b.toJSON());
    assert.deepEqual(JSON.parse(JSON.stringify(a)), { hsv: { hue: 0, saturation: 100, value: 100 }, rgb: { red: 255, green: 0, blue: 0 } });
  });
  it('toJSON returns copies', () => {
    const c = Color.fromRgb(1, 2, 3)!;
    const j = c.toJSON();
    j.rgb.red = 99;
    j.hsv.hue = 99;
    assert.equal(c.rgb.red, 1);
    assert.notEqual(c.hsv.hue, 99);
  });
});

describe('RGB night light', () => {
  it('applyBrightnessToRgb matches pyvesync', () => each(G.applyBrightness, 4, applyBrightnessToRgb));
  it('normalizeToFullBrightness matches pyvesync', () => each(G.normalize, 3, normalizeToFullBrightness));
  it('rgbToColorSliderLocation matches pyvesync', () => each(G.slider, 3, (r, g, b) => [rgbToColorSliderLocation(r, g, b)]));

  // Ported from pyvesync tests/test_colors.py
  it('normalizing black stays black', () => assert.deepEqual(normalizeToFullBrightness(0, 0, 0), [0, 0, 0]));
  it('applying brightness to black stays black', () => assert.deepEqual(applyBrightnessToRgb(0, 0, 0, 50), [0, 0, 0]));
  it('normalizing recovers full brightness', () => {
    const dimmed = applyBrightnessToRgb(252, 50, 0, 40);
    assert.equal(Math.max(...normalizeToFullBrightness(...dimmed)), 255);
  });
  it('brightness rounds instead of truncating', () => assert.equal(applyBrightnessToRgb(255, 129, 64, 51)[1], 66));
  for (const [i, [r, g, b, want]] of (G.gradient as number[][]).entries()) {
    it(`slider anchor ${i} maps to ${want}`, () => assert.equal(rgbToColorSliderLocation(r, g, b), want));
  }
  it('slider location stays within bounds', () => {
    const loc = rgbToColorSliderLocation(10, 200, 30);
    assert.ok(loc >= 0 && loc <= 100);
  });
});
