import type {
  AccessType,
  ConnectorType,
  Env,
  PlanFilters,
  RoutePoint,
  Station,
  StationPort,
} from '../types';
import { bboxGeohashPrefixes, corridorGeohashes } from '../lib/geo';

/**
 * D1 обмежує кількість зв'язаних параметрів у запиті сотнею, тому IN по комірках
 * ріжемо на порції. Запас у 20 параметрів — під фільтри (мережі, конектори).
 */
const MAX_CELLS_PER_QUERY = 90;

interface StationRowDb {
  id: number;
  name: string;
  lat: number;
  lon: number;
  max_power_kw: number;
  connectors: string;
  network_id: number | null;
  network_name: string | null;
  is_free: number;
  port_count: number;
  country_code: string | null;
  address: string | null;
  usage_cost: string | null;
  access_type: string | null;
  last_verified: number | null;
  connections: string | null;
  status_operational: number | null;
  pay_at_location: number | null;
  membership_required: number | null;
  access_key_required: number | null;
}

/** Прапорець з БД: 1/0 — відомо, NULL — даних немає. */
const flag = (v: number | null): boolean | null => (v === null ? null : v === 1);

function parsePorts(raw: string | null): StationPort[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as StationPort[]) : [];
  } catch {
    // Пошкоджений JSON не має ламати вибірку — просто лишаємось без деталей портів.
    return [];
  }
}

function toStation(r: StationRowDb): Station {
  return {
    id: r.id,
    name: r.name,
    lat: r.lat,
    lon: r.lon,
    maxPowerKw: r.max_power_kw,
    connectors: r.connectors.split(',').filter(Boolean) as ConnectorType[],
    networkId: r.network_id,
    networkName: r.network_name,
    isFree: r.is_free === 1,
    portCount: r.port_count,
    countryCode: r.country_code,
    address: r.address,
    usageCost: r.usage_cost,
    accessType: (r.access_type as AccessType | null) ?? null,
    lastVerified: r.last_verified,
    ports: parsePorts(r.connections),
    statusOperational: r.status_operational !== 0,
    payAtLocation: flag(r.pay_at_location),
    membershipRequired: flag(r.membership_required),
    accessKeyRequired: flag(r.access_key_required),
  };
}

export interface BboxQuery {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
  networkIds: number[];
  minPowerKw: number;
  freeOnly: boolean;
  limit: number;
}

/**
 * Станції у видимій частині мапи. Окремий шлях від планування: тут потрібен
 * простий прямокутник, а не коридор, і завжди стоїть жорсткий ліміт —
 * інакше на дрібному масштабі в браузер поїдуть десятки тисяч точок.
 */
export async function stationsInBbox(env: Env, q: BboxQuery): Promise<Station[]> {
  const conditions = ['s.lat BETWEEN ? AND ?', 's.lon BETWEEN ? AND ?', 's.max_power_kw >= ?'];
  const params: unknown[] = [q.minLat, q.maxLat, q.minLon, q.maxLon, q.minPowerKw];

  // Без цього D1 ішов по індексу потужності й читав десятки тисяч рядків на кожен
  // зсув мапи. Префікси складаються лише з алфавіту geohash, тож їх можна вбудувати.
  const ranges = bboxGeohashPrefixes(q.minLat, q.maxLat, q.minLon, q.maxLon).map(
    (p) => `(s.geohash5 >= '${p}' AND s.geohash5 < '${p}{')`,
  );
  conditions.push(`(${ranges.join(' OR ')})`);

  // id мереж уже провалідовані як числа, тому вбудовуємо їх у SQL:
  // список буває довгим і разом з рештою вилазить за ліміт параметрів D1.
  if (q.networkIds.length > 0) {
    conditions.push(`s.network_id IN (${q.networkIds.map((id) => Math.trunc(id)).join(',')})`);
  }

  if (q.freeOnly) conditions.push('s.is_free = 1');

  const { results } = await env.DB.prepare(
    `SELECT s.id, s.name, s.lat, s.lon, s.max_power_kw, s.connectors, s.network_id,
            n.name AS network_name, s.is_free, s.port_count, s.country_code, s.address,
            s.usage_cost, s.access_type, s.last_verified, s.connections,
            s.status_operational, s.pay_at_location, s.membership_required, s.access_key_required
     FROM stations s INDEXED BY idx_stations_geohash5
     LEFT JOIN networks n ON n.id = s.network_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY s.max_power_kw DESC
     LIMIT ?`,
  )
    .bind(...params, q.limit)
    .all<StationRowDb>();

  return (results ?? []).map(toStation);
}

/**
 * Станції в коридорі навколо маршруту, вже відфільтровані під запит користувача.
 *
 * Вибірка йде по geohash5-комірках — без цього D1 сканує всю таблицю станцій
 * на кожне планування.
 */
export async function stationsAlongRoute(
  env: Env,
  points: RoutePoint[],
  filters: PlanFilters,
  vehicleConnectors: ConnectorType[],
  corridorKm = filters.maxDetourKm,
): Promise<Station[]> {
  if (points.length === 0) return [];

  const cells = corridorGeohashes(points, corridorKm, 5);
  const wantedConnectors =
    filters.connectors.length > 0
      ? filters.connectors.filter((c) => vehicleConnectors.includes(c))
      : vehicleConnectors;
  if (wantedConnectors.length === 0) return [];

  const conditions: string[] = [];
  const baseParams: unknown[] = [];

  conditions.push('s.max_power_kw >= ?');
  baseParams.push(filters.minPowerKw);

  if (filters.freeOnly) conditions.push('s.is_free = 1');

  // Мережі й конектори вбудовуємо прямо в SQL, а не біндимо: список виключених
  // мереж буває довгим і разом із комірками вилазить за ліміт параметрів D1.
  // Це безпечно, бо id вже провалідовані як числа, а конектори — це фіксований enum.
  if (filters.excludedNetworkIds.length > 0) {
    const ids = filters.excludedNetworkIds.map((id) => Math.trunc(id)).join(',');
    conditions.push(`(s.network_id IS NULL OR s.network_id NOT IN (${ids}))`);
  }

  // Конектори зберігаються як CSV — перевіряємо входження з роздільниками,
  // щоб 'type2' не збігався з 'type2x' у майбутньому.
  conditions.push(
    `(${wantedConnectors
      .map((c) => `(',' || s.connectors || ',') LIKE '%,${c},%'`)
      .join(' OR ')})`,
  );

  const byId = new Map<number, Station>();

  for (let i = 0; i < cells.length; i += MAX_CELLS_PER_QUERY) {
    const chunk = cells.slice(i, i + MAX_CELLS_PER_QUERY);
    const sql =
      `SELECT s.id, s.name, s.lat, s.lon, s.max_power_kw, s.connectors, s.network_id,
              n.name AS network_name, s.is_free, s.port_count, s.country_code, s.address,
              s.usage_cost, s.access_type, s.last_verified, s.connections,
            s.status_operational, s.pay_at_location, s.membership_required, s.access_key_required
       FROM stations s
       LEFT JOIN networks n ON n.id = s.network_id
       WHERE s.geohash5 IN (${chunk.map(() => '?').join(',')})
         AND ${conditions.join(' AND ')}`;

    const { results } = await env.DB.prepare(sql)
      .bind(...chunk, ...baseParams)
      .all<StationRowDb>();

    for (const r of results ?? []) byId.set(r.id, toStation(r));
  }

  return [...byId.values()];
}
