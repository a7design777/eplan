import { describe, expect, it } from 'vitest';
import { bboxGeohashPrefixes, geohashEncode } from '../src/lib/geo';

describe('bboxGeohashPrefixes', () => {
  it.each([
    [50.1, 50.4, 14.2, 14.7],
    [47, 53, 8, 18],
    [-1, 1, -1, 1],
  ])('накриває всю область %f…%f, %f…%f', (minLat, maxLat, minLon, maxLon) => {
    const cells = bboxGeohashPrefixes(minLat, maxLat, minLon, maxLon);
    expect(cells.length).toBeLessThanOrEqual(80);
    for (let i = 0; i <= 10; i++) {
      for (let j = 0; j <= 10; j++) {
        const hash = geohashEncode(
          minLat + ((maxLat - minLat) * i) / 10,
          minLon + ((maxLon - minLon) * j) / 10,
          5,
        );
        expect(cells.some((c) => hash.startsWith(c))).toBe(true);
      }
    }
  });
});
