/** Коротший проміжок без зарядки на трасі — звичайна справа, а не попередження. */
const MIN_GAP_KM = 50;

/** Проміжки між сусідніми позначками зарядок (км від старту), довші за поріг. */
export function chargerGaps(
  chargerKm: number[],
  totalKm: number,
): { fromKm: number; toKm: number }[] {
  const gaps: { fromKm: number; toKm: number }[] = [];
  let prev = 0;
  for (const km of [...chargerKm, totalKm].sort((a, b) => a - b)) {
    if (km - prev >= MIN_GAP_KM) gaps.push({ fromKm: prev, toKm: Math.min(km, totalKm) });
    prev = Math.max(prev, km);
  }
  return gaps;
}
