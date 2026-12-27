import { describe, expect, it } from 'vitest';
import { planImport } from '../src/stations/import';

describe('planImport', () => {
  const poi = (ID: number, extra: object = {}) => ({
    ID,
    AddressInfo: { Latitude: 50, Longitude: 30, CountryID: 7 },
    Connections: [{ ConnectionTypeID: 33, PowerKW: 150 }],
    ...extra,
  });

  it('зберігає країну й видаляє демонтовані', () => {
    const r = planImport([poi(1), poi(2, { StatusTypeID: 200 })], [{ ID: 7, ISOCode: 'UA' }]);
    expect(r.rows.map((x) => [x.id, x.countryCode])).toEqual([[1, 'UA']]);
    expect(r.deleteIds).toEqual([2]);
  });
});
