import type { LatLon } from '../types';

const EARTH_RADIUS_KM = 6371.0088;

const toRad = (deg: number): number => (deg * Math.PI) / 180;

/** Відстань по великому колу, км. */
export function haversineKm(a: LatLon, b: LatLon): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Декодує encoded polyline. Valhalla віддає з precision 6, Google Maps — 5.
 * Повертає координати у порядку [lat, lon].
 */
export function decodePolyline(encoded: string, precision = 6): [number, number][] {
  const factor = 10 ** precision;
  const coords: [number, number][] = [];
  let index = 0;
  let lat = 0;
  let lon = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte: number;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lon += result & 1 ? ~(result >> 1) : result >> 1;

    coords.push([lat / factor, lon / factor]);
  }
  return coords;
}

const GEOHASH_ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';

/** Geohash-кодування. Довжина 5 ≈ комірка 5×5 км — саме те, що треба для коридору маршруту. */
export function geohashEncode(lat: number, lon: number, length = 5): string {
  let latMin = -90;
  let latMax = 90;
  let lonMin = -180;
  let lonMax = 180;
  let hash = '';
  let bits = 0;
  let bitCount = 0;
  let isLon = true;

  while (hash.length < length) {
    if (isLon) {
      const mid = (lonMin + lonMax) / 2;
      if (lon >= mid) {
        bits = (bits << 1) | 1;
        lonMin = mid;
      } else {
        bits = bits << 1;
        lonMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        bits = (bits << 1) | 1;
        latMin = mid;
      } else {
        bits = bits << 1;
        latMax = mid;
      }
    }
    isLon = !isLon;
    bitCount++;
    if (bitCount === 5) {
      hash += GEOHASH_ALPHABET[bits];
      bits = 0;
      bitCount = 0;
    }
  }
  return hash;
}

/**
 * Набір geohash-комірок, що покривають коридор радіусом radiusKm навколо полілінії.
 * Комірки беруться з кроком, меншим за їх розмір, тому дірок між ними не лишається.
 */
export function corridorGeohashes(
  points: LatLon[],
  radiusKm: number,
  precision = 5,
): string[] {
  const cells = new Set<string>();
  // Комірка geohash довжини 5 — приблизно 4.9×4.9 км; беремо половину як крок.
  const cellKm = precision >= 5 ? 4.9 : 39;
  const stepKm = cellKm / 2;
  const ringCount = Math.ceil(radiusKm / stepKm);

  let lastSampled: LatLon | null = null;
  for (const p of points) {
    if (lastSampled && haversineKm(lastSampled, p) < stepKm) continue;
    lastSampled = p;

    const latStepDeg = stepKm / 111.32;
    const lonStepDeg = stepKm / (111.32 * Math.max(0.05, Math.cos(toRad(p.lat))));
    // Кути квадратної сітки лежать далі за радіус коридору — відкидаємо їх,
    // інакше на довгому маршруті набирається вдвічі більше комірок, ніж потрібно.
    const maxOffsetKm = radiusKm + (cellKm * Math.SQRT2) / 2;

    for (let i = -ringCount; i <= ringCount; i++) {
      for (let j = -ringCount; j <= ringCount; j++) {
        if (Math.hypot(i * stepKm, j * stepKm) > maxOffsetKm) continue;
        cells.add(geohashEncode(p.lat + i * latStepDeg, p.lon + j * lonStepDeg, precision));
      }
    }
  }
  return [...cells];
}

/**
 * Проріджує полілінію алгоритмом Дугласа — Пекера.
 *
 * Потрібно тільки для малювання: Valhalla віддає точку кожні ~70 м, і на
 * маршруті в 1200 км це 18 тисяч координат, тобто майже 400 КБ на кожен
 * варіант маршруту. На мобільному інтернеті це відчутно, а на екрані різниці
 * немає — при толерансі в десятки метрів лінія візуально та сама.
 *
 * Розрахунки цим не користуються: вони працюють з повним набором точок.
 */
export function simplifyLine(line: [number, number][], toleranceKm: number): [number, number][] {
  if (line.length <= 2) return line;

  const keep = new Uint8Array(line.length);
  keep[0] = 1;
  keep[line.length - 1] = 1;

  // Ітеративно, а не рекурсією: на 18 тисячах точок рекурсія ризикує стеком.
  const stack: [number, number][] = [[0, line.length - 1]];
  const kLat = 111.32;

  while (stack.length > 0) {
    const [first, last] = stack.pop()!;
    if (last <= first + 1) continue;

    const [aLat, aLon] = [line[first]![1], line[first]![0]];
    const [bLat, bLon] = [line[last]![1], line[last]![0]];
    const kLon = kLat * Math.cos(toRad(aLat));

    const ax = aLon * kLon;
    const ay = aLat * kLat;
    const dx = bLon * kLon - ax;
    const dy = bLat * kLat - ay;
    const lenSq = dx * dx + dy * dy;

    let worst = -1;
    let worstIndex = first;
    for (let i = first + 1; i < last; i++) {
      const px = line[i]![0] * kLon - ax;
      const py = line[i]![1] * kLat - ay;
      const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq));
      const d = Math.hypot(px - t * dx, py - t * dy);
      if (d > worst) {
        worst = d;
        worstIndex = i;
      }
    }

    if (worst > toleranceKm) {
      keep[worstIndex] = 1;
      stack.push([first, worstIndex], [worstIndex, last]);
    }
  }

  return line.filter((_, i) => keep[i] === 1);
}

/**
 * Просторовий індекс сегментів полілінії.
 *
 * Без нього пошук найближчого сегмента перебирає всю лінію: на маршруті
 * Мадрид — Мон-Сен-Мішель це 15 000 точок на кожну з кількох тисяч станцій,
 * тобто десятки мільйонів операцій — Worker'а вбиває ліміт процесорного часу.
 *
 * Ключ комірки будується так, щоб її розмір був не меншим за коридор пошуку:
 * тоді достатньо перевірити комірку станції та вісім сусідніх.
 */
export interface SegmentIndex {
  cells: Map<string, number[]>;
  cellKm: number;
}

function cellKey(lat: number, lon: number, cellKm: number): string {
  const latStep = cellKm / 111.32;
  const lonStep = cellKm / (111.32 * Math.max(0.05, Math.cos(toRad(lat))));
  return `${Math.floor(lat / latStep)}:${Math.floor(lon / lonStep)}`;
}

export function buildSegmentIndex(line: LatLon[], cellKm: number): SegmentIndex {
  const cells = new Map<string, number[]>();
  const add = (key: string, i: number) => {
    const list = cells.get(key);
    if (list) list.push(i);
    else cells.set(key, [i]);
  };

  for (let i = 0; i < line.length - 1; i++) {
    // Точки полілінії йдуть через десятки метрів, а комірка — кілометри,
    // тож реєстрації обох кінців сегмента достатньо, щоб його не загубити.
    add(cellKey(line[i]!.lat, line[i]!.lon, cellKm), i);
    const nextKey = cellKey(line[i + 1]!.lat, line[i + 1]!.lon, cellKm);
    if (nextKey !== cellKey(line[i]!.lat, line[i]!.lon, cellKm)) add(nextKey, i);
  }
  return { cells, cellKm };
}

/**
 * Те саме, що distanceToPolylineKm, але дивиться лише в сусідні комірки індексу.
 * Повертає null, якщо поблизу немає жодного сегмента — станція далеко від маршруту.
 */
export function distanceToIndexedLine(
  point: LatLon,
  line: LatLon[],
  index: SegmentIndex,
): { distanceKm: number; index: number; t: number } | null {
  const latStep = index.cellKm / 111.32;
  const lonStep = index.cellKm / (111.32 * Math.max(0.05, Math.cos(toRad(point.lat))));

  const candidates: number[] = [];
  for (let di = -1; di <= 1; di++) {
    for (let dj = -1; dj <= 1; dj++) {
      const key = cellKey(point.lat + di * latStep, point.lon + dj * lonStep, index.cellKm);
      const list = index.cells.get(key);
      if (list) candidates.push(...list);
    }
  }
  if (candidates.length === 0) return null;

  return nearestOnSegments(point, line, candidates);
}

/**
 * Найкоротша відстань від точки до полілінії, км, разом з індексом найближчого сегмента.
 * Плоска апроксимація — на масштабі кількох км похибка нехтовна.
 */
export function distanceToPolylineKm(
  point: LatLon,
  line: LatLon[],
): { distanceKm: number; index: number; t: number } {
  const all: number[] = [];
  for (let i = 0; i < line.length - 1; i++) all.push(i);
  return nearestOnSegments(point, line, all);
}

/** Спільне ядро: найближча точка серед заданого набору сегментів. */
function nearestOnSegments(
  point: LatLon,
  line: LatLon[],
  segments: number[],
): { distanceKm: number; index: number; t: number } {
  let best = Infinity;
  let bestIndex = 0;
  let bestT = 0;
  const kLat = 111.32;
  const kLon = 111.32 * Math.cos(toRad(point.lat));

  for (const i of segments) {
    const a = line[i]!;
    const b = line[i + 1];
    if (!b) continue;
    const ax = (a.lon - point.lon) * kLon;
    const ay = (a.lat - point.lat) * kLat;
    const bx = (b.lon - point.lon) * kLon;
    const by = (b.lat - point.lat) * kLat;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq === 0 ? 0 : -(ax * dx + ay * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx;
    const cy = ay + t * dy;
    const d = Math.hypot(cx, cy);
    if (d < best) {
      best = d;
      bestIndex = i;
      bestT = t;
    }
  }
  // t — положення проєкції всередині сегмента [0..1]. Без нього прив'язка станції
  // до маршруту округлюється до початку сегмента, що на довгих сегментах дає
  // помилку в кілька кілометрів.
  return { distanceKm: best, index: bestIndex, t: bestT };
}

/** Точка на половині шляху по ламаній через задані точки. */
export function midpointAlong(points: LatLon[]): LatLon {
  const legs = points.slice(1).map((p, i) => haversineKm(points[i]!, p));
  let left = legs.reduce((s, x) => s + x, 0) / 2;
  for (let i = 0; i < legs.length; i++) {
    const len = legs[i]!;
    if (left <= len && len > 0) {
      const a = points[i]!;
      const b = points[i + 1]!;
      const t = left / len;
      return { lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t };
    }
    left -= len;
  }
  return points[0]!;
}

/**
 * Префікси geohash, що накривають прямокутник: вибірка станцій іде по їхньому
 * індексу й читає лише видиму область, а не всю таблицю.
 */
export function bboxGeohashPrefixes(
  minLat: number,
  maxLat: number,
  minLon: number,
  maxLon: number,
  maxCells = 80,
): string[] {
  let cells: string[] = [];
  for (const length of [4, 3, 2]) {
    // Розмір комірки: біти по черзі дістаються довготі й широті.
    const latStep = 180 / 2 ** Math.floor((length * 5) / 2);
    const lonStep = 360 / 2 ** Math.ceil((length * 5) / 2);
    const rows = Math.floor((maxLat + 90) / latStep) - Math.floor((minLat + 90) / latStep) + 1;
    const cols = Math.floor((maxLon + 180) / lonStep) - Math.floor((minLon + 180) / lonStep) + 1;
    if (rows * cols > maxCells && length > 2) continue;

    cells = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const lat = (Math.floor((minLat + 90) / latStep) + r + 0.5) * latStep - 90;
        const lon = (Math.floor((minLon + 180) / lonStep) + c + 0.5) * lonStep - 180;
        cells.push(geohashEncode(lat, lon, length));
      }
    }
    break;
  }
  return cells;
}
