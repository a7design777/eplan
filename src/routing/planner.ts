import type {
  ChargeStop,
  LatLon,
  ChargingStrategy,
  ConnectorType,
  Env,
  PlanRequest,
  RoutePlan,
  RoutePoint,
  Station,
  Vehicle,
  Waypoint,
} from '../types';
import { buildSegmentIndex, distanceToIndexedLine, haversineKm, simplifyLine } from '../lib/geo';
import { stationsAlongRoute } from '../stations/query';
import { batteryTempAfterDriving, chargeTime, requiredSocPct, usableStationPowerKw } from './charge-curve';
import { chargerGaps } from './gaps';
import { stopCost, tripCost } from './pricing';
import { cumulativeEnergyKwh, energyAtDistanceKwh } from './consumption';
import type { RouteResult, RoutingProvider } from './provider';

/** Під'їзд, підключення, оплата — фіксована накладна на кожну зупинку. */
const STOP_OVERHEAD_MIN = 5;
/** Менше портів — реальний ризик стати в чергу. */
const FEW_PORTS = 2;
/**
 * Понад стільки без підтвердження в OCM — станція могла зникнути.
 *
 * Чотири роки, а не два: у базі половина записів старша за два роки, тож поріг
 * у 2 роки давав би попередження на кожній другій зупинці — це шум, а не сигнал.
 * За чотирма роками лишається чверть станцій, і це вже щось значить.
 */
const STALE_AFTER_DAYS = 1460;

/** Попередження про конкретну станцію: те, що варто знати до виїзду. */
function stationCautions(station: Station, nowSec: number): string[] {
  const out: string[] = [];

  if (station.portCount <= FEW_PORTS) {
    out.push(
      station.portCount === 1
        ? 'Лише один порт — можна потрапити в чергу'
        : `Портів лише ${station.portCount} — можлива черга`,
    );
  }

  if (station.lastVerified === null) {
    out.push('Дані не підтверджені — станція може не працювати');
  } else if (isStale(station, nowSec)) {
    const years = Math.floor((nowSec - station.lastVerified) / 86400 / 365);
    out.push(`Дані не оновлювались ${years} р. — перевірте перед виїздом`);
  }

  return out;
}

function isStale(station: Station, nowSec: number): boolean {
  if (station.lastVerified === null) return true;
  return (nowSec - station.lastVerified) / 86400 > STALE_AFTER_DAYS;
}
/** Крок профілю висот у запиті до рушія, м. */
const ELEVATION_INTERVAL_M = 100;
/** Скільки варіантів заміни віддавати на мапу. */
/**
 * Скільки альтернативних зарядок віддавати на мапу.
 *
 * Триста — це вже «усе, що є» для більшості маршрутів: у коридорі 5 км навіть
 * на Мадрид — Барселона стільки не набирається. Ліміт лишається запобіжником,
 * щоб на трансєвропейському маршруті в браузер не поїхали тисячі точок.
 */
const MAX_NEARBY_STATIONS = 300;

/**
 * Коридор для списку альтернатив, км.
 *
 * Не залежить від `maxDetourKm`: той обмежує, куди планувальник сам заведе
 * машину, а тут користувач лише дивиться, що є поблизу, і вирішує сам.
 */
const NEARBY_CORRIDOR_KM = 5;

interface StrategyParams {
  /** До якого SoC заряджаємось, коли попереду ще одна зупинка. */
  chargeCeilingPct: number;
  /** Мінімальна відстань між зупинками, км. */
  minLegKm: number;
  /**
   * Бажана довжина відрізка, км. null — їхати якнайдалі.
   * Задана — шукаємо зарядку саме біля цієї позначки.
   */
  targetLegKm: number | null;
}

/**
 * Верхні відсотки заряду набираються найповільніше, тому «менше зупинок»
 * і «швидше доїхати» — різні цілі. Стратегія обирає компроміс.
 */
export function strategyParams(strategy: ChargingStrategy): StrategyParams {
  switch (strategy) {
    case 'fewest_stops':
      return { chargeCeilingPct: 95, minLegKm: 40, targetLegKm: null };
    case 'short_stops':
      // 70 % — приблизно там, де більшість авто ще тримає високу потужність.
      return { chargeCeilingPct: 70, minLegKm: 60, targetLegKm: 130 };
    default:
      return { chargeCeilingPct: 85, minLegKm: 25, targetLegKm: null };
  }
}

interface Candidate {
  station: Station;
  /** Позиція проєкції станції на маршрут, км від старту. */
  distanceKm: number;
  detourKm: number;
}

/** Проєктує станції на маршрут і відкидає ті, що далі за дозволений об'їзд. */
export function projectStations(
  stations: Station[],
  points: RoutePoint[],
  maxDetourKm: number,
): Candidate[] {
  const out: Candidate[] = [];
  // Комірка не менша за коридор — тоді достатньо переглянути сусідні дев'ять.
  const index = buildSegmentIndex(points, Math.max(maxDetourKm, 2));

  for (const station of stations) {
    const hit = distanceToIndexedLine(station, points, index);
    if (!hit) continue;
    const { distanceKm: detourKm, index: segment, t } = hit;
    if (detourKm > maxDetourKm) continue;
    const from = points[segment]!;
    const to = points[segment + 1] ?? from;
    const distanceKm = from.distanceKm + t * (to.distanceKm - from.distanceKm);
    out.push({ station, distanceKm, detourKm });
  }
  out.sort((a, b) => a.distanceKm - b.distanceKm);
  return out;
}

/**
 * Оцінка кандидата. Головне — просування вперед: зупинка на 20 км раніше за
 * потрібне коштує зайвого часу на всьому маршруті. Далі йде потужність, бо саме
 * вона визначає час стоянки. Об'їзд штрафується подвійно — туди й назад.
 */
function score(
  c: Candidate,
  windowStartKm: number,
  windowEndKm: number,
  params: StrategyParams,
  preferredNetworkIds: number[],
  nowSec: number,
  vehicle: Vehicle,
  connectors: ConnectorType[],
): number {
  const span = Math.max(1, windowEndKm - windowStartKm);
  const detourPenalty = c.detourKm / 5;

  /*
   * Головне — не потужність сама по собі, а скільки часу забере стоянка.
   * Різниця між 150 і 250 кВт це кілька хвилин, а між 150 і 11 кВт — години.
   * Без цього планувальник спокійно ставив зупинку на 11 кВт біля дороги
   * і планував там майже п'ять годин, бо вона просто трапилась ближче.
   */
  const effectivePowerKw = Math.max(1, usableStationPowerKw(c.station, vehicle, connectors));
  const referenceKwh = vehicle.batteryKwh * 0.3;
  const chargeHours = referenceKwh / effectivePowerKw;
  const timePenalty = chargeHours * 1.2;
  const freeBonus = c.station.isFree ? 0.15 : 0;
  const portBonus = Math.min(0.1, c.station.portCount / 80);
  const favouriteBonus =
    c.station.networkId !== null && preferredNetworkIds.includes(c.station.networkId) ? 0.8 : 0;

  // Станції з одним портом і давно не підтверджені менш надійні — знижуємо,
  // але не відкидаємо: інколи іншої поруч просто немає.
  const fewPortsPenalty = c.station.portCount <= FEW_PORTS ? 0.25 : 0;
  const stalePenalty = isStale(c.station, nowSec) ? 0.5 : 0;

  // При «частих коротких» їхати якнайдалі не треба — цінна зарядка біля позначки.
  let placement: number;
  if (params.targetLegKm !== null) {
    const wanted = windowStartKm + params.targetLegKm;
    const miss = Math.abs(c.distanceKm - wanted) / params.targetLegKm;
    placement = Math.max(0, 1 - miss);
  } else {
    placement = (c.distanceKm - windowStartKm) / span;
  }

  return (
    placement * 1.6 +
    freeBonus +
    portBonus +
    favouriteBonus -
    timePenalty -
    detourPenalty * 0.7 -
    fewPortsPenalty -
    stalePenalty
  );
}

interface SelectedStop {
  candidate: Candidate;
  arrivalSocPct: number;
}

/** Енергія, витрачена на об'їзд до станції і назад, кВт·год. */
function detourEnergyKwh(vehicle: Vehicle, detourKm: number): number {
  return (vehicle.baseConsumptionWhPerKm * 2 * detourKm) / 1000;
}

export function selectStops(
  candidates: Candidate[],
  points: RoutePoint[],
  cumulative: number[],
  req: PlanRequest,
): { stops: SelectedStop[]; unreachable: boolean; warnings: string[] } {
  const { vehicle, filters } = req;
  const params = strategyParams(filters.chargingStrategy);
  const totalKm = points[points.length - 1]?.distanceKm ?? 0;
  const warnings: string[] = [];
  const stops: SelectedStop[] = [];
  const nowSec = Math.floor(Date.now() / 1000);

  let socPct = req.startSocPct;
  let atKm = 0;

  /*
   * Обов'язкові зупинки, обрані користувачем на мапі. Ідемо до найближчої з них
   * як до проміжної цілі: якщо заряду не вистачає — доберемо автоматичну зупинку
   * перед нею, але саму її не пропускаємо й не замінюємо «зручнішою».
   */
  const forced = candidates
    .filter((c) => req.forcedStationIds.includes(c.station.id))
    .sort((a, b) => a.distanceKm - b.distanceKm);
  let forcedIndex = 0;

  for (let guard = 0; guard < 40; guard++) {
    const energyAtStart = energyAtDistanceKwh(points, cumulative, atKm);
    const usableKwh = ((socPct - filters.reserveSocPct) / 100) * vehicle.batteryKwh;

    // Наступна обов'язкова зупинка попереду — вона головніша за «доїхати далі».
    while (forcedIndex < forced.length && forced[forcedIndex]!.distanceKm <= atKm) forcedIndex++;
    const nextForced = forced[forcedIndex];

    // Чи дістанемось фінішу з потрібним залишком? (Якщо попереду немає
    // обов'язкових зупинок — інакше спершу треба заїхати на них.)
    if (!nextForced) {
      const toFinishKwh = energyAtDistanceKwh(points, cumulative, totalKm) - energyAtStart;
      const finishSocPct = socPct - (toFinishKwh / vehicle.batteryKwh) * 100;
      if (finishSocPct >= req.targetSocPct) {
        return { stops, unreachable: false, warnings };
      }
    }

    if (usableKwh <= 0) {
      warnings.push('Стартового заряду не вистачає навіть щоб рушити із заданим резервом.');
      return { stops, unreachable: true, warnings };
    }

    // Найдальша точка, куди дотягнемось на поточному заряді.
    const reachEnergyKwh = energyAtStart + usableKwh;
    const maxReachKm = distanceForEnergy(points, cumulative, reachEnergyKwh, totalKm);

    // Обов'язкова зупинка в межах досяжності — їдемо саме на неї, без вибору.
    if (nextForced) {
      const needKwh =
        energyAtDistanceKwh(points, cumulative, nextForced.distanceKm) -
        energyAtStart +
        detourEnergyKwh(vehicle, nextForced.detourKm);

      if (needKwh <= usableKwh) {
        stops.push({
          candidate: nextForced,
          arrivalSocPct: socPct - (needKwh / vehicle.batteryKwh) * 100,
        });
        socPct = params.chargeCeilingPct;
        atKm = nextForced.distanceKm;
        forcedIndex++;
        continue;
      }
      // Не дотягуємо — нижче добереться проміжна зупинка перед нею.
    }

    const windowStartKm = atKm + params.minLegKm;
    const inWindow = candidates.filter(
      (c) =>
        c.distanceKm > windowStartKm &&
        c.distanceKm <= maxReachKm &&
        // Об'їзд теж треба чимось проїхати.
        energyAtDistanceKwh(points, cumulative, c.distanceKm) -
          energyAtStart +
          detourEnergyKwh(vehicle, c.detourKm) <=
          usableKwh,
    );

    if (inWindow.length === 0) {
      // Пробуємо ще раз без мінімального відступу — на випадок рідкої мережі.
      const relaxed = candidates.filter(
        (c) => c.distanceKm > atKm + 1 && c.distanceKm <= maxReachKm,
      );
      if (relaxed.length === 0) {
        warnings.push(
          `Немає зарядки, що підходить під фільтри, на ділянці ${Math.round(atKm)}–${Math.round(maxReachKm)} км.`,
        );
        return { stops, unreachable: true, warnings };
      }
      inWindow.push(...relaxed);
    }

    let best = inWindow[0]!;
    let bestScore = -Infinity;
    for (const c of inWindow) {
      const s = score(c, atKm, maxReachKm, params, filters.preferredNetworkIds, nowSec, vehicle, filters.connectors);
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }

    const spentKwh =
      energyAtDistanceKwh(points, cumulative, best.distanceKm) -
      energyAtStart +
      detourEnergyKwh(vehicle, best.detourKm);
    const arrivalSocPct = socPct - (spentKwh / vehicle.batteryKwh) * 100;

    stops.push({ candidate: best, arrivalSocPct });

    // На етапі вибору заряджаємо «зі стелею» — точні рівні порахує trimStops.
    socPct = params.chargeCeilingPct;
    atKm = best.distanceKm;
  }

  warnings.push('Перевищено ліміт зупинок — маршрут занадто довгий для автоматичного планування.');
  return { stops, unreachable: true, warnings };
}

/** Дистанція, на якій накопичена витрата досягає targetKwh. */
function distanceForEnergy(
  points: RoutePoint[],
  cumulative: number[],
  targetKwh: number,
  maxKm: number,
): number {
  if (cumulative.length === 0) return 0;
  const last = cumulative.length - 1;
  if (targetKwh >= cumulative[last]!) return maxKm;

  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cumulative[mid]! <= targetKwh) lo = mid;
    else hi = mid;
  }
  const span = cumulative[hi]! - cumulative[lo]!;
  if (span <= 0) return points[lo]!.distanceKm;
  const t = (targetKwh - cumulative[lo]!) / span;
  return points[lo]!.distanceKm + t * (points[hi]!.distanceKm - points[lo]!.distanceKm);
}

/**
 * Прибирає зайву зарядку: кожна зупинка заряджається рівно стільки, скільки треба
 * щоб дістатись наступної (або фінішу з цільовим SoC) із резервом.
 *
 * Це головна економія часу — верхні відсотки заряду найповільніші, і заряджати
 * «про запас» на кожній зупинці означає втрачати десятки хвилин на маршрут.
 */
export function trimStops(
  selected: SelectedStop[],
  points: RoutePoint[],
  cumulative: number[],
  req: PlanRequest,
): { stops: ChargeStop[]; arrivalSocPct: number | null; warnings: string[] } {
  const { vehicle, filters } = req;
  const params = strategyParams(filters.chargingStrategy);
  const totalKm = points[points.length - 1]?.distanceKm ?? 0;
  const warnings: string[] = [];
  const stops: ChargeStop[] = [];
  const nowSec = Math.floor(Date.now() / 1000);

  let socPct = req.startSocPct;
  let atKm = 0;

  for (let i = 0; i < selected.length; i++) {
    const cur = selected[i]!;
    const spentKwh =
      energyAtDistanceKwh(points, cumulative, cur.candidate.distanceKm) -
      energyAtDistanceKwh(points, cumulative, atKm) +
      detourEnergyKwh(vehicle, cur.candidate.detourKm);
    const arrivalSocPct = socPct - (spentKwh / vehicle.batteryKwh) * 100;

    const next = selected[i + 1];
    const nextKm = next ? next.candidate.distanceKm : totalKm;
    const legKwh =
      energyAtDistanceKwh(points, cumulative, nextKm) -
      energyAtDistanceKwh(points, cumulative, cur.candidate.distanceKm) +
      (next ? detourEnergyKwh(vehicle, next.candidate.detourKm) : 0);

    // На фініші треба не резерв, а цільовий SoC користувача.
    const reserveForLeg = next ? filters.reserveSocPct : req.targetSocPct;
    let targetSoc = requiredSocPct(vehicle, legKwh, reserveForLeg);
    // Стеля стратегії діє лише поки попереду ще є зупинки: на останній треба
    // набрати рівно стільки, скільки просив користувач, хай навіть це 100 %.
    const ceiling = next ? Math.max(params.chargeCeilingPct, targetSoc) : 100;
    targetSoc = Math.min(ceiling, Math.max(targetSoc, arrivalSocPct));

    const stationPowerKw = usableStationPowerKw(cur.candidate.station, vehicle, filters.connectors);
    const result = chargeTime(
      vehicle,
      arrivalSocPct,
      targetSoc,
      stationPowerKw,
      Infinity,
      batteryTempAfterDriving(
        filters.temperatureC,
        cur.candidate.distanceKm + (req.drivenKm ?? 0),
      ),
    );

    if (result.endSocPct + 0.5 < targetSoc) {
      warnings.push(
        `Станція «${cur.candidate.station.name}» не дає дозарядитись до потрібного рівня.`,
      );
    }

    stops.push({
      station: cur.candidate.station,
      distanceKm: cur.candidate.distanceKm,
      arrivalSocPct: round1(arrivalSocPct),
      departureSocPct: round1(result.endSocPct),
      chargeDurationMin: Math.round(result.durationMin),
      totalStopMin: Math.round(result.durationMin + STOP_OVERHEAD_MIN),
      energyAddedKwh: round1(result.energyAddedKwh),
      detourKm: round1(cur.candidate.detourKm),
      averagePowerKw: Math.round(result.averagePowerKw),
      cost: stopCost(cur.candidate.station, result.energyAddedKwh),
      cautions: stationCautions(cur.candidate.station, nowSec),
    });

    socPct = result.endSocPct;
    atKm = cur.candidate.distanceKm;
  }

  const tailKwh =
    energyAtDistanceKwh(points, cumulative, totalKm) - energyAtDistanceKwh(points, cumulative, atKm);
  const arrivalSocPct = socPct - (tailKwh / vehicle.batteryKwh) * 100;

  // Від'ємний заряд означає, що останній відрізок фізично не проїхати. Повертати
  // «-120 %» як заряд на фініші не можна — це виглядає як справжній результат.
  if (arrivalSocPct < 0) {
    warnings.push('Останнього відрізка не подолати: до фінішу не вистачає заряду.');
    return { stops, arrivalSocPct: null, warnings };
  }

  return { stops, arrivalSocPct: round1(arrivalSocPct), warnings };
}

const round1 = (v: number): number => Math.round(v * 10) / 10;

/** Будує повний план для вже отриманого маршруту. */
export async function planForRoute(
  env: Env,
  route: RouteResult,
  req: PlanRequest,
): Promise<RoutePlan> {
  const { vehicle, filters } = req;
  const points = route.points;
  const cumulative = cumulativeEnergyKwh(points, vehicle, {
    temperatureC: filters.temperatureC,
  });

  // Тягнемо з бази ширший коридор, ніж потрібно планувальнику: та сама вибірка
  // живить і список альтернатив, який показуємо на мапі.
  const stations = await stationsAlongRoute(
    env,
    points,
    filters,
    vehicle.connectors,
    Math.max(filters.maxDetourKm, NEARBY_CORRIDOR_KM),
  );
  // Проєктуємо один раз по ширшому коридору, а вужчий набір для планувальника
  // просто відфільтровуємо: повторна проєкція на довгому маршруті — це десятки
  // мільйонів зайвих операцій.
  const nearbyCandidates = projectStations(
    stations,
    points,
    Math.max(filters.maxDetourKm, NEARBY_CORRIDOR_KM),
  );
  const excluded = new Set(req.excludedStationIds ?? []);
  const candidates = nearbyCandidates.filter(
    (c) => c.detourKm <= filters.maxDetourKm && !excluded.has(c.station.id),
  );

  const selection = selectStops(candidates, points, cumulative, req);
  const trimmed = trimStops(selection.stops, points, cumulative, req);

  /*
   * Варіанти заміни для мапи. Беремо найпотужніші з тих, що близько до дороги:
   * у коридорі бувають тисячі точок, і слати їх усі в браузер немає сенсу.
   * Обрані зупинки звідси прибираємо — вони вже показані як зупинки.
   */
  const chosenIds = new Set(trimmed.stops.map((s) => s.station.id));
  const nearbyStations = nearbyCandidates
    .filter((c) => !chosenIds.has(c.station.id))
    .sort((a, b) => b.station.maxPowerKw - a.station.maxPowerKw || a.detourKm - b.detourKm)
    .slice(0, MAX_NEARBY_STATIONS)
    .map((c) => ({ station: c.station, distanceKm: round1(c.distanceKm), detourKm: round1(c.detourKm) }))
    .sort((a, b) => a.distanceKm - b.distanceKm);

  const chargingDurationMin = trimmed.stops.reduce((s, x) => s + x.totalStopMin, 0);
  const detourKm = trimmed.stops.reduce((s, x) => s + x.detourKm * 2, 0);
  const warnings = [...selection.warnings, ...trimmed.warnings];

  if (stations.length === 0) {
    warnings.push('У коридорі маршруту не знайдено жодної станції під ваші фільтри.');
  }

  return {
    waypoints: req.waypoints,
    stops: trimmed.stops,
    // 30 м — на екрані невідрізнити від повної лінії, але даних у рази менше.
    geometry: simplifyLine(
      points.map((p) => [p.lon, p.lat] as [number, number]),
      0.03,
    ),
    totalDistanceKm: round1(route.distanceKm + detourKm),
    drivingDurationMin: Math.round(route.durationMin),
    chargingDurationMin,
    totalDurationMin: Math.round(route.durationMin) + chargingDurationMin,
    // Непроїзний маршрут не має достовірного заряду на фініші — краще «невідомо»,
    // ніж число, яке виглядає як справжній результат.
    arrivalSocPct: selection.unreachable ? null : trimmed.arrivalSocPct,
    totalEnergyKwh: round1(cumulative[cumulative.length - 1] ?? 0),
    cost: tripCost(trimmed.stops.map((s) => s.cost)),
    tolls: {
      hasTolls: route.hasToll,
      countries: [],
      tollDistanceKm: round1(route.tollDistanceKm),
    },
    unreachable: selection.unreachable,
    warnings,
    nearbyStations,
    // Рахуємо з усіх станцій: у список для мапи влазять лише найпотужніші,
    // і за ним «порожніми» виглядали ділянки, де зарядки насправді є.
    chargerGaps: chargerGaps(
      nearbyCandidates.map((c) => c.distanceKm),
      points[points.length - 1]?.distanceKm ?? 0,
    ),
  };
}

/** Рушій не приймає більше точок в одному запиті. */
const MAX_ROUTE_LOCATIONS = 20;

/**
 * Перепрокладає маршрут через самі зарядки і перераховує час, кілометри й заряд.
 *
 * Перший прохід лише обирає станції, вважаючи заїзд прямою лінією туди й назад.
 * Справжній з'їзд із траси довший, і без цього кроку ні лінія на мапі, ні час
 * його не бачили. Якщо рушій відмовив — лишаємо попередню оцінку.
 */
export async function routeThroughStops(
  provider: RoutingProvider,
  draft: RoutePlan,
  route: RouteResult,
  req: PlanRequest,
  excludeTolls: boolean,
): Promise<RoutePlan> {
  if (draft.stops.length === 0 || draft.unreachable) return draft;

  // Зарядка, що проєктується на самий фініш, усе одно має бути перед ним.
  const lastKm = route.waypointDistancesKm[req.waypoints.length - 1] ?? route.distanceKm;
  const via = [
    ...req.waypoints.map((point, i) => ({
      point,
      km: route.waypointDistancesKm[i] ?? 0,
      stop: null as ChargeStop | null,
    })),
    ...draft.stops.map((stop) => ({
      point: { lat: stop.station.lat, lon: stop.station.lon, name: stop.station.name } as Waypoint,
      km: Math.min(stop.distanceKm, lastKm - 0.001),
      stop: stop as ChargeStop | null,
    })),
  ].sort((a, b) => a.km - b.km);
  if (via.length > MAX_ROUTE_LOCATIONS) return draft;

  let real: RouteResult;
  try {
    real = await provider.route(
      via.map((v) => v.point),
      {
        excludeTolls,
        elevationIntervalM: ELEVATION_INTERVAL_M,
        stopIndexes: via.flatMap((v, i) => (v.stop ? [i] : [])),
      },
    );
  } catch {
    return draft;
  }

  const points = real.points;
  const cumulative = cumulativeEnergyKwh(points, req.vehicle, {
    temperatureC: req.filters.temperatureC,
  });
  const selected: SelectedStop[] = via.flatMap((v, i) =>
    v.stop
      ? [
          {
            candidate: {
              station: v.stop.station,
              distanceKm: real.waypointDistancesKm[i] ?? v.km,
              detourKm: 0,
            },
            arrivalSocPct: v.stop.arrivalSocPct,
          },
        ]
      : [],
  );
  const trimmed = trimStops(selected, points, cumulative, req);
  // Об'їзд уже входить у маршрут, а на картці зупинки лишаємо його довідково.
  const stops = trimmed.stops.map((s, i) => ({
    ...s,
    detourKm: draft.stops[i]?.detourKm ?? 0,
  }));

  const warnings = [...trimmed.warnings];
  for (const s of stops) {
    if (s.arrivalSocPct < req.filters.reserveSocPct - 1) {
      warnings.push(
        `Заїзд на «${s.station.name}» довший, ніж очікувалось: приїдете з ${Math.round(s.arrivalSocPct)} %.`,
      );
    }
  }

  const nearby = projectStations(
    draft.nearbyStations.map((n) => n.station),
    points,
    Math.max(req.filters.maxDetourKm, NEARBY_CORRIDOR_KM),
  ).map((c) => ({
    station: c.station,
    distanceKm: round1(c.distanceKm),
    detourKm: round1(c.detourKm),
  }));

  const chargingDurationMin = stops.reduce((s, x) => s + x.totalStopMin, 0);
  return {
    ...draft,
    stops,
    nearbyStations: nearby,
    chargerGaps: draft.chargerGaps?.map((g) => ({
      fromKm: (g.fromKm * real.distanceKm) / route.distanceKm,
      toKm: (g.toKm * real.distanceKm) / route.distanceKm,
    })),
    linkPoints: via.map((v) => v.point),
    geometry: simplifyLine(
      points.map((p) => [p.lon, p.lat] as [number, number]),
      0.03,
    ),
    totalDistanceKm: round1(real.distanceKm),
    drivingDurationMin: Math.round(real.durationMin),
    chargingDurationMin,
    totalDurationMin: Math.round(real.durationMin) + chargingDurationMin,
    arrivalSocPct: trimmed.arrivalSocPct,
    totalEnergyKwh: round1(cumulative[cumulative.length - 1] ?? 0),
    cost: tripCost(stops.map((s) => s.cost)),
    tolls: { hasTolls: real.hasToll, countries: [], tollDistanceKm: round1(real.tollDistanceKm) },
    warnings,
  };
}

/** Скільки альтернативних варіантів проїзду просити в рушія. */
const ALTERNATE_ROUTES = 2;

/**
 * Понад цю довжину альтернативні варіанти не рахуємо.
 *
 * Кожен варіант — це повний прохід: вибірка станцій з бази, проєкція тисяч
 * точок на полілінію, планування зупинок. На маршруті в 1750 км чотири таких
 * проходи вичерпували процесорний час Worker'а, і користувач отримував 503
 * замість маршруту. Краще один надійний варіант, ніж три, яких не буде.
 *
 * Обхід платних доріг лишається за будь-якої довжини — він цінніший, бо міняє
 * не форму дороги, а вартість поїздки.
 */
const ALTERNATES_MAX_KM = 900;

/** Груба оцінка довжини маршруту до звернення до рушія. */
function straightLineKm(waypoints: LatLon[]): number {
  let km = 0;
  for (let i = 1; i < waypoints.length; i++) km += haversineKm(waypoints[i - 1]!, waypoints[i]!);
  // Реальна дорога довша за пряму приблизно на чверть.
  return km * 1.25;
}

/** Точка входу: основний маршрут, альтернативні варіанти і обхід платних доріг. */
/**
 * Етапи розрахунку — щоб інтерфейс показував, що саме зараз відбувається,
 * а не крутилку на дев'ять секунд.
 */
export type PlanStage = 'route' | 'stations' | 'alternatives' | 'tollFree';

export type ProgressFn = (stage: PlanStage) => void;

export async function plan(
  env: Env,
  provider: RoutingProvider,
  req: PlanRequest,
  onProgress: ProgressFn = () => {},
): Promise<{ primary: RoutePlan; tollFree: RoutePlan | null; alternatives: RoutePlan[] }> {
  const longTrip = straightLineKm(req.waypoints) > ALTERNATES_MAX_KM;

  onProgress('route');
  const routes = await provider.routes(req.waypoints, {
    excludeTolls: req.filters.avoidTolls,
    elevationIntervalM: ELEVATION_INTERVAL_M,
    alternates: longTrip ? 0 : ALTERNATE_ROUTES,
  });

  const [mainRoute, ...alternateRoutes] = routes;
  if (!mainRoute) throw new Error('Не вдалося прокласти маршрут');

  onProgress('stations');
  const planThrough = async (route: RouteResult, excludeTolls: boolean) =>
    routeThroughStops(provider, await planForRoute(env, route, req), route, req, excludeTolls);
  const primary = await planThrough(mainRoute, req.filters.avoidTolls);

  const alternatives: RoutePlan[] = [];
  if (alternateRoutes.length > 0) onProgress('alternatives');
  for (const r of alternateRoutes) {
    alternatives.push(await planThrough(r, req.filters.avoidTolls));
  }

  // Обхід платних рахуємо лише коли є що обходити і користувач ще не попросив обхід.
  if (!primary.tolls.hasTolls || req.filters.avoidTolls) {
    return { primary, tollFree: null, alternatives };
  }

  try {
    onProgress('tollFree');
    const freeRoute = await provider.route(req.waypoints, {
      excludeTolls: true,
      elevationIntervalM: ELEVATION_INTERVAL_M,
    });
    const tollFree = await planThrough(freeRoute, true);
    return { primary, tollFree, alternatives };
  } catch {
    // Без платних доріг маршрут може не існувати — це нормально.
    return { primary, tollFree: null, alternatives };
  }
}
