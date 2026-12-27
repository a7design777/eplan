import { describe, expect, it } from 'vitest';
import { reverseName, searchPlaces, type Fetcher } from '../src/geocode/geocode';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const openMeteo = {
  results: [
    { name: 'Берлін', latitude: 52.5, longitude: 13.4, admin1: 'Берлін', country: 'Німеччина' },
    { name: 'Берлін', latitude: 44.4, longitude: -71.1, country: 'США' },
  ],
};

/** Photon відмовляє, решта відповідає. */
const photonDown: Fetcher = async (url) => {
  if (url.includes('photon')) return json({}, 403);
  if (url.includes('open-meteo')) return json(openMeteo);
  return json({ display_name: 'вулиця, місто' });
};

describe('пошук адрес', () => {
  it('бере Photon, поки той відповідає', async () => {
    const r = await searchPlaces('Berlin', { lat: 50, lon: 14 }, { fetcher: async (url) => {
      expect(url).toContain('lat=50&lon=14');
      return json({
        features: [{ geometry: { coordinates: [13.4, 52.5] }, properties: { name: 'Berlin' } }],
      });
    } });
    expect(r.source).toBe('photon');
    expect(r.places).toEqual([{ lat: 52.5, lon: 13.4, name: 'Berlin' }]);
  });

  it('переходить на запасний і повідомляє, чим відповів Photon', async () => {
    const r = await searchPlaces('Берлін', null, { fetcher: photonDown });
    expect(r.source).toBe('open-meteo');
    expect(r.photonError).toBe('HTTP 403');
    expect(r.places[0]?.name).toBe('Берлін, Німеччина');
  });

  it('у запасному ставить точну назву й велике місто перед близьким селом', async () => {
    const r = await searchPlaces('Munich', { lat: 52.5, lon: 13.4 }, {
      fetcher: async (url) =>
        url.includes('photon')
          ? json({}, 521)
          : json({
              results: [
                { name: 'Mnich', latitude: 49, longitude: 15 },
                { name: 'Munich', latitude: 48.1, longitude: 11.6, population: 1500000 },
              ],
            }),
    });
    expect(r.places[0]?.name).toBe('Munich');
  });

  it('з ключем Geoapify підказує вулиці під час набору', async () => {
    const r = await searchPlaces('Хрещатик', null, {
      geoapifyKey: 'k',
      fetcher: async (url) =>
        url.includes('geoapify')
          ? json({ results: [{ lat: 50, lon: 30, formatted: 'вулиця Хрещатик' }] })
          : photonDown(url),
    });
    expect(r.source).toBe('geoapify');
  });

  it('вулиці через Nominatim шукає лише після явного «Пошук»', async () => {
    const down: Fetcher = async (url) =>
      url.includes('nominatim')
        ? json([{ lat: '50.1', lon: '30.2', display_name: 'вулиця Хрещатик' }])
        : photonDown(url);
    const typed = await searchPlaces('Хрещатик', null, { fetcher: down });
    const submitted = await searchPlaces('Хрещатик', null, { submitted: true, fetcher: down });
    expect(typed.source).toBe('open-meteo');
    expect(submitted.places).toEqual([{ lat: 50.1, lon: 30.2, name: 'вулиця Хрещатик' }]);
  });

  it('кидає помилку, коли не відповідає ніхто', async () => {
    await expect(searchPlaces('Berlin', null, { fetcher: async () => json({}, 500) })).rejects.toThrow();
  });

  it('називає точку з карти через запасний, а без нього повертає null', async () => {
    expect(await reverseName({ lat: 50, lon: 30 }, photonDown)).toBe('вулиця, місто');
    expect(await reverseName({ lat: 50, lon: 30 }, async () => json({}, 500))).toBeNull();
  });
});
