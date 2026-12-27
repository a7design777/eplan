import { describe, expect, it } from 'vitest';
import { remainingVia } from '../web/lib/progress';

/** Пряма вздовж меридіана, близько 222 км. */
const line: [number, number][] = Array.from({ length: 41 }, (_, i) => [10, 50 + i * 0.05]);

describe('remainingVia', () => {
  const via = [
    { lat: 50.5, lon: 10 },
    { lat: 51.5, lon: 10 },
  ];

  it('відкидає пройдені точки й рахує проїхане', () => {
    const r = remainingVia(line, { lat: 51, lon: 10.01 }, via);
    expect(r.via).toEqual([via[1]]);
    expect(r.drivenKm).toBeCloseTo(111, 0);
  });

  it('далеко від маршруту нічого не відкидає', () => {
    expect(remainingVia(line, { lat: 51, lon: 14 }, via)).toEqual({ via, drivenKm: 0 });
  });
});
