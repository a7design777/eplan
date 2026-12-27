import { describe, expect, it } from 'vitest';
import { batteryTempAfterDriving } from '../src/routing/charge-curve';
import { chargerGaps } from '../src/routing/gaps';

describe('batteryTempAfterDriving', () => {
  it('гріє батарею в дорозі, але не вище 20 °C', () => {
    expect(batteryTempAfterDriving(0, 0)).toBe(0);
    expect(batteryTempAfterDriving(0, 100)).toBeCloseTo(8);
    expect(batteryTempAfterDriving(2, 1000)).toBe(20);
    expect(batteryTempAfterDriving(30, 500)).toBe(30);
  });
});

describe('chargerGaps', () => {
  it('виділяє лише довгі проміжки', () => {
    expect(chargerGaps([30, 60, 180], 200)).toEqual([{ fromKm: 60, toKm: 180 }]);
    expect(chargerGaps([], 40)).toEqual([]);
    expect(chargerGaps([], 90)).toEqual([{ fromKm: 0, toKm: 90 }]);
  });
});
