import { describe, expect, it } from 'vitest';
import { formatVersion } from '../web/lib/version';

describe('formatVersion', () => {
  it('показує час коміту за Києвом, взимку UTC+2', () => {
    expect(formatVersion(new Date('2026-12-27T14:12:00Z'))).toBe('2026.12.27.1612');
  });

  it('влітку UTC+3 і переносить дату через північ', () => {
    expect(formatVersion(new Date('2026-06-30T21:05:00Z'))).toBe('2026.07.01.0005');
  });
});
