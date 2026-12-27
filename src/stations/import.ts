import type { Env } from '../types';
import {
  EUROPE_COUNTRIES,
  OCM_API,
  toStationRow,
  type OcmPoi,
  type StationRow,
} from './ocm';

// Той самий поріг, що й у scripts/fetch-stations.ts — інакше cron поступово
// вимивав би з дзеркала все, що нижче 50 кВт.
const MIN_POWER_KW = 3;
const MAX_RESULTS = 15000;
const CURSOR_KEY = 'ocm_last_modified';
const BATCH_SIZE = 200;

export interface OcmCountry {
  ID: number;
  ISOCode: string;
}

/**
 * Що зробити з пачкою змінених станцій. Станцію, що більше не годиться
 * (демонтована, зламана, без потрібних портів), треба видалити: інакше вона
 * назавжди лишиться в дзеркалі й планувальник вестиме на неї людей.
 */
export function planImport(
  pois: OcmPoi[],
  countries: OcmCountry[],
): { rows: StationRow[]; deleteIds: number[] } {
  const codeById = new Map(countries.map((c) => [c.ID, c.ISOCode]));
  const rows: StationRow[] = [];
  const deleteIds: number[] = [];
  for (const poi of pois) {
    const countryId = poi.AddressInfo?.CountryID;
    const code = countryId != null ? (codeById.get(countryId) ?? null) : null;
    const row = toStationRow(poi, code, MIN_POWER_KW);
    if (row) rows.push(row);
    else deleteIds.push(poi.ID);
  }
  return { rows, deleteIds };
}

/**
 * Інкрементальне оновлення дзеркала станцій (cron).
 *
 * Тягне тільки те, що змінилось з минулого разу — повний імпорт Європи в cron
 * не влазить у ліміти, для нього є scripts/fetch-stations.ts.
 */
export async function importStations(env: Env): Promise<{ updated: number; since: string }> {
  if (!env.OCM_API_KEY) throw new Error('Не налаштовано OCM_API_KEY');

  const cursor = await env.DB.prepare('SELECT value FROM import_state WHERE key = ?')
    .bind(CURSOR_KEY)
    .first<{ value: string }>();

  // Перший запуск після bulk-імпорту: беремо вікно в 30 днів назад.
  const since =
    cursor?.value ?? new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);

  const headers = { 'X-API-Key': env.OCM_API_KEY };
  const getJson = async <T>(url: string): Promise<T> => {
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`OCM ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };

  const reference = await getJson<{ Countries?: OcmCountry[] }>(
    `${OCM_API}/referencedata/?key=${env.OCM_API_KEY}`,
  );
  const europe = (reference.Countries ?? []).filter((c) => EUROPE_COUNTRIES.includes(c.ISOCode));
  // Без фільтра країн OCM віддав би зміни з усього світу.
  if (europe.length === 0) throw new Error('OCM не повернув довідник країн');

  const pois = await getJson<OcmPoi[]>(
    `${OCM_API}/poi/?key=${env.OCM_API_KEY}&output=json&compact=true&verbose=false` +
      `&countryid=${europe.map((c) => c.ID).join(',')}` +
      `&minpowerkw=${MIN_POWER_KW}&maxresults=${MAX_RESULTS}&modifiedsince=${since}`,
  );
  if (pois.length >= MAX_RESULTS) console.warn('Імпорт уперся в ліміт, частину змін пропущено');
  const { rows, deleteIds } = planImport(pois, europe);

  const now = Math.floor(Date.now() / 1000);
  const statements: D1PreparedStatement[] = [];
  const insert = env.DB.prepare(
    `INSERT OR REPLACE INTO stations
     (id, name, lat, lon, geohash5, max_power_kw, connectors, network_id, is_free,
      port_count, country_code, address, usage_cost, access_type, last_verified,
      connections, status_operational, pay_at_location, membership_required,
      access_key_required, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const remove = env.DB.prepare('DELETE FROM stations WHERE id = ?');
  for (const id of deleteIds) statements.push(remove.bind(id));

  for (const row of rows) {
    statements.push(
      insert.bind(
        row.id, row.name, row.lat, row.lon, row.geohash5, row.maxPowerKw, row.connectors,
        row.networkId, row.isFree, row.portCount, row.countryCode, row.address, row.usageCost,
        row.accessType, row.lastVerified, row.connections, row.statusOperational,
        row.payAtLocation, row.membershipRequired, row.accessKeyRequired, now,
      ),
    );
  }

  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    await env.DB.batch(statements.slice(i, i + BATCH_SIZE));
  }

  const newCursor = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    'INSERT OR REPLACE INTO import_state (key, value, updated_at) VALUES (?, ?, ?)',
  )
    .bind(CURSOR_KEY, newCursor, now)
    .run();

  return { updated: rows.length, since };
}
