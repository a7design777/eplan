/**
 * Номер версії — це час коміту за Києвом: `2026.12.27.1612`.
 *
 * Росте сам із кожним релізом, тож його не треба піднімати руками (і не буває
 * конфліктів між гілками). Лічильник комітів не годиться: CI клонує репозиторій
 * неповністю, і число вийшло б неправильним.
 */
export function formatVersion(commitDate: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(commitDate);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value;
  return `${get('year')}.${get('month')}.${get('day')}.${get('hour')}${get('minute')}`;
}
