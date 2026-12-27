import { buildSegmentIndex, distanceToIndexedLine, haversineKm } from '../../src/lib/geo';
import type { LatLon } from '../../src/types';

/** Далі від лінії маршруту вважаємо, що людина з нього з'їхала. */
const ON_ROUTE_KM = 10;

/**
 * Які проміжні точки ще попереду і скільки вже проїхано.
 * Якщо людина далеко від маршруту — нічого не відкидаємо.
 */
export function remainingVia<T extends LatLon>(
  geometry: [number, number][],
  here: LatLon,
  via: T[],
): { via: T[]; drivenKm: number } {
  const points = geometry.map(([lon, lat]) => ({ lat, lon }));
  if (points.length < 2) return { via, drivenKm: 0 };
  const index = buildSegmentIndex(points, ON_ROUTE_KM);
  const along = [0];
  for (let i = 1; i < points.length; i++) {
    along.push(along[i - 1]! + haversineKm(points[i - 1]!, points[i]!));
  }
  const position = (p: LatLon): number | null => {
    const hit = distanceToIndexedLine(p, points, index);
    if (!hit || hit.distanceKm > ON_ROUTE_KM) return null;
    const from = along[hit.index]!;
    return from + hit.t * ((along[hit.index + 1] ?? from) - from);
  };

  const at = position(here);
  if (at === null) return { via, drivenKm: 0 };
  return { via: via.filter((p) => (position(p) ?? Infinity) > at), drivenKm: at };
}
