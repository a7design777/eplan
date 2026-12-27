import type { LatLon, Waypoint } from '../types';

/**
 * Геокодування: Photon, а коли він відмовляє — запасні безкоштовні сервіси.
 *
 * Публічний Photon не дає жодних гарантій і вже переставав відповідати нашому
 * Worker'у: пошук адрес тоді зникав повністю. Запасний для пошуку — Open-Meteo
 * (знає лише міста й індекси). Nominatim для пошуку з підказками не годиться:
 * його правила це прямо забороняють. Для одного кліку по мапі — дозволяють.
 */
const PHOTON = 'https://photon.komoot.io';
const OPEN_METEO = 'https://geocoding-api.open-meteo.com/v1/search';
const GEOAPIFY = 'https://api.geoapify.com/v1/geocode/autocomplete';
const NOMINATIM_SEARCH = 'https://nominatim.openstreetmap.org/search';
const NOMINATIM_REVERSE = 'https://nominatim.openstreetmap.org/reverse';

const HEADERS = { 'User-Agent': 'eplan/1.0 (+https://e.car-ua.com)' };
const LIMIT = 6;
const TIMEOUT_MS = 6000;

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface SearchOptions {
  /** Явний пошук, а не підказки під час набору: тільки тоді можна йти в Nominatim. */
  submitted?: boolean;
  /** Ключ безкоштовного тарифу Geoapify. Без нього цей сервіс пропускаємо. */
  geoapifyKey?: string;
  fetcher?: Fetcher;
}

export interface SearchResult {
  places: Waypoint[];
  source: 'photon' | 'geoapify' | 'nominatim' | 'open-meteo';
  /** Чим відповів Photon, якщо довелось брати запасний: без цього причину не з'ясувати. */
  photonError?: string;
}

/** Однакові сусідні частини («Berlin, Berlin, Germany») у назві зайві. */
const joinName = (parts: (string | undefined)[]): string =>
  parts.filter((v, i, arr) => v && arr.indexOf(v) === i).join(', ');

async function getJson<T>(fetcher: Fetcher, url: string): Promise<T> {
  const res = await fetcher(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

interface PhotonResponse {
  features?: { geometry: { coordinates: [number, number] }; properties: Record<string, string> }[];
}

async function photonSearch(fetcher: Fetcher, q: string, near: LatLon | null): Promise<Waypoint[]> {
  const bias = near ? `&lat=${near.lat}&lon=${near.lon}` : '';
  const data = await getJson<PhotonResponse>(
    fetcher,
    `${PHOTON}/api/?q=${encodeURIComponent(q)}&limit=${LIMIT}&lang=en${bias}`,
  );
  return (data.features ?? []).map((f) => ({
    lon: f.geometry.coordinates[0],
    lat: f.geometry.coordinates[1],
    name: joinName([f.properties.name, f.properties.city, f.properties.state, f.properties.country]),
  }));
}

interface OpenMeteoResponse {
  results?: {
    population?: number;
    name: string;
    latitude: number;
    longitude: number;
    admin1?: string;
    country?: string;
  }[];
}

async function openMeteoSearch(fetcher: Fetcher, q: string): Promise<Waypoint[]> {
  // Мова впливає і на те, за якими назвами шукати: кирилиці потрібна українська.
  const language = /[\u0400-\u04FF]/.test(q) ? 'uk' : 'en';
  const data = await getJson<OpenMeteoResponse>(
    fetcher,
    `${OPEN_METEO}?name=${encodeURIComponent(q)}&count=20&language=${language}`,
  );
  /*
   * Точна назва, далі — за населенням. Близькість тут не годиться: на «Munich»
   * першим ставало чеське село Mnich лише тому, що воно ближче до Берліна.
   */
  const wanted = q.toLowerCase();
  const exact = (name: string): number => (name.toLowerCase() === wanted ? 1 : 0);
  return (data.results ?? [])
    .sort((a, b) => exact(b.name) - exact(a.name) || (b.population ?? 0) - (a.population ?? 0))
    .slice(0, LIMIT)
    .map((r) => ({
      lat: r.latitude,
      lon: r.longitude,
      name: joinName([r.name, r.admin1, r.country]),
    }));
}

async function geoapifySearch(
  fetcher: Fetcher,
  q: string,
  near: LatLon | null,
  key: string,
): Promise<Waypoint[]> {
  // У Geoapify порядок «довгота, широта».
  const bias = near ? `&bias=proximity:${near.lon},${near.lat}` : '';
  const data = await getJson<{ results?: { lat: number; lon: number; formatted: string }[] }>(
    fetcher,
    `${GEOAPIFY}?text=${encodeURIComponent(q)}&format=json&lang=uk&limit=${LIMIT}${bias}&apiKey=${key}`,
  );
  return (data.results ?? []).map((r) => ({ lat: r.lat, lon: r.lon, name: r.formatted }));
}

async function nominatimSearch(
  fetcher: Fetcher,
  q: string,
  near: LatLon | null,
): Promise<Waypoint[]> {
  // viewbox без bounded — лише перевага тому, що поруч, а не обмеження.
  const bias = near
    ? `&viewbox=${near.lon - 2},${near.lat + 2},${near.lon + 2},${near.lat - 2}`
    : '';
  const data = await getJson<{ lat: string; lon: string; display_name: string }[]>(
    fetcher,
    `${NOMINATIM_SEARCH}?q=${encodeURIComponent(q)}&format=jsonv2&limit=${LIMIT}&accept-language=uk${bias}`,
  );
  return data.map((r) => ({ lat: Number(r.lat), lon: Number(r.lon), name: r.display_name }));
}

/** Кидає помилку лише тоді, коли не відповіли обидва сервіси. */
export async function searchPlaces(
  q: string,
  near: LatLon | null,
  { submitted = false, geoapifyKey, fetcher = (url, init) => fetch(url, init) }: SearchOptions = {},
): Promise<SearchResult> {
  try {
    return { places: await photonSearch(fetcher, q, near), source: 'photon' };
  } catch (err) {
    const photonError = (err as Error).message;
    // Вміє підказувати вулиці під час набору, чого не можуть запасні без ключа.
    if (geoapifyKey) {
      try {
        const places = await geoapifySearch(fetcher, q, near, geoapifyKey);
        if (places.length > 0) return { places, source: 'geoapify', photonError };
      } catch {
        // Ліміт або невірний ключ — ідемо далі.
      }
    }
    if (submitted) {
      try {
        const places = await nominatimSearch(fetcher, q, near);
        if (places.length > 0) return { places, source: 'nominatim', photonError };
      } catch {
        // Лишається пошук по містах.
      }
    }
    return {
      places: await openMeteoSearch(fetcher, q),
      source: 'open-meteo',
      photonError,
    };
  }
}

/** Назва точки за координатами. null — жоден сервіс не відповів. */
export async function reverseName(
  point: LatLon,
  fetcher: Fetcher = (url, init) => fetch(url, init),
): Promise<string | null> {
  const { lat, lon } = point;
  try {
    const data = await getJson<PhotonResponse>(
      fetcher,
      `${PHOTON}/reverse?lat=${lat}&lon=${lon}&lang=en`,
    );
    const p = data.features?.[0]?.properties;
    const name = p ? joinName([p.name, p.street, p.city, p.state, p.country]) : '';
    if (name) return name;
  } catch {
    // Пробуємо запасний.
  }

  try {
    const data = await getJson<{ display_name?: string }>(
      fetcher,
      `${NOMINATIM_REVERSE}?lat=${lat}&lon=${lon}&format=jsonv2&accept-language=uk`,
    );
    return data.display_name ?? null;
  } catch {
    return null;
  }
}
