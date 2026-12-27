import type { ConnectorType, Station, StationPort, Vehicle } from '../types';

/** Понад цю потужність Type 2 — це вже постійний струм (старі Tesla Supercharger). */
const MAX_AC_PORT_KW = 43;

function isAcPort(port: StationPort): boolean {
  if (port.type === 'schuko') return true;
  // Роз'єм Tesla понад 22 кВт — уже Supercharger.
  const limitKw = port.type === 'tesla' ? 22 : MAX_AC_PORT_KW;
  return (port.type === 'type2' || port.type === 'tesla') && port.powerKw <= limitKw;
}

/**
 * Скільки кВт ця станція реально віддасть цьому авто.
 *
 * `maxPowerKw` станції — найбільше серед усіх портів. Він бреше двічі: змінний
 * струм обмежений бортовим зарядним (11 кВт у авто проти 22 на колонці), а
 * найшвидший порт може мати роз'єм, якого в авто немає.
 */
export function usableStationPowerKw(
  station: Station,
  vehicle: Vehicle,
  connectors: ConnectorType[] = [],
): number {
  const allowed = vehicle.connectors.filter(
    (c) => connectors.length === 0 || connectors.includes(c),
  );
  let best = 0;
  for (const port of station.ports) {
    if (!allowed.includes(port.type)) continue;
    // Невідома потужність порту — спираємось на загальну по станції.
    const powerKw = port.powerKw > 0 ? port.powerKw : station.maxPowerKw;
    const limitKw = isAcPort({ ...port, powerKw }) ? vehicle.maxAcPowerKw : vehicle.maxDcPowerKw;
    best = Math.max(best, Math.min(powerKw, limitKw));
  }
  // Деталей портів немає — лишається тільки загальна цифра.
  return best > 0 ? best : Math.min(station.maxPowerKw, vehicle.maxDcPowerKw);
}

/** Втрати на зарядці: до батареї доходить менше, ніж видає станція. */
const CHARGING_EFFICIENCY = 0.92;

/**
 * Множник потужності зарядки від температури батареї.
 *
 * Холодний акумулятор фізично не приймає струм: літій не встигає інтеркалюватись,
 * і BMS ріже потужність, щоб не осаджувати метал на аноді. На морозі це найбільша
 * похибка планування — обіцяєш 20 хв, а реально стоїш 40.
 *
 * Числа орієнтовні: без преконденціонування при 0 °C авто бере приблизно половину
 * від паспортної потужності, при -15 °C — близько чверті. Спека теж ріже, але значно
 * менше і лише на високих SoC.
 */
export function batteryTemperatureFactor(temperatureC: number): number {
  const t = Math.max(-30, Math.min(50, temperatureC));
  if (t >= 15 && t <= 35) return 1;
  if (t > 35) return 1 - (t - 35) * 0.012;

  // Від 15 до -20 °C падіння приблизно лінійне, далі виходить на поличку.
  const factor = 1 - (15 - t) * 0.026;
  return Math.max(0.2, factor);
}

/** До такої температури батарея гріється сама від їзди, °C. */
const DRIVING_BATTERY_C = 20;
/** Наскільки вона тепліє за кілометр. Оцінка, не вимір: +12 °C за 150 км траси. */
const WARMING_C_PER_KM = 0.08;

/**
 * Температура батареї після drivenKm дороги. Раніше бралась температура повітря,
 * і взимку кожна зупинка виглядала як зарядка щойно з морозу.
 */
export function batteryTempAfterDriving(ambientC: number, drivenKm: number): number {
  if (ambientC >= DRIVING_BATTERY_C) return ambientC;
  return Math.min(DRIVING_BATTERY_C, ambientC + Math.max(0, drivenKm) * WARMING_C_PER_KM);
}

/**
 * Потужність, яку авто прийме при заданому SoC, кВт.
 * Лінійна інтерполяція між точками кривої, обмежена потужністю станції.
 */
export function powerAtSoc(
  vehicle: Vehicle,
  socPct: number,
  stationPowerKw: number,
  temperatureC = 20,
): number {
  const curve = vehicle.chargeCurve;
  if (curve.length === 0) return Math.min(vehicle.maxDcPowerKw, stationPowerKw);

  const soc = Math.max(0, Math.min(100, socPct));
  let vehiclePowerKw: number;

  if (soc <= curve[0]!.socPct) {
    vehiclePowerKw = curve[0]!.powerKw;
  } else if (soc >= curve[curve.length - 1]!.socPct) {
    vehiclePowerKw = curve[curve.length - 1]!.powerKw;
  } else {
    vehiclePowerKw = curve[curve.length - 1]!.powerKw;
    for (let i = 1; i < curve.length; i++) {
      const prev = curve[i - 1]!;
      const cur = curve[i]!;
      if (soc <= cur.socPct) {
        const span = cur.socPct - prev.socPct;
        const t = span <= 0 ? 0 : (soc - prev.socPct) / span;
        vehiclePowerKw = prev.powerKw + t * (cur.powerKw - prev.powerKw);
        break;
      }
    }
  }

  // Температура ріже саме те, що приймає авто; станція від холоду не слабшає.
  const coldLimited = vehiclePowerKw * batteryTemperatureFactor(temperatureC);
  return Math.max(0, Math.min(coldLimited, vehicle.maxDcPowerKw, stationPowerKw));
}

export interface ChargeResult {
  durationMin: number;
  energyAddedKwh: number;
  averagePowerKw: number;
  /** Фактичний кінцевий SoC — може бути нижчим за цільовий, якщо впертись у ліміт часу. */
  endSocPct: number;
}

/**
 * Час зарядки від fromSoc до toSoc, хв.
 *
 * Інтегруємо криву чисельно з кроком 0.5 % — потужність падає нелінійно, тому
 * ділити енергію на «середню потужність» не можна: на високих SoC помилка кратна.
 */
export function chargeTime(
  vehicle: Vehicle,
  fromSocPct: number,
  toSocPct: number,
  stationPowerKw: number,
  maxDurationMin = Infinity,
  temperatureC = 20,
): ChargeResult {
  const from = Math.max(0, Math.min(100, fromSocPct));
  const to = Math.max(0, Math.min(100, toSocPct));
  if (to <= from) {
    return { durationMin: 0, energyAddedKwh: 0, averagePowerKw: 0, endSocPct: from };
  }

  const stepPct = 0.5;
  const energyPerStepKwh = (vehicle.batteryKwh * stepPct) / 100;
  let durationMin = 0;
  let soc = from;

  while (soc < to) {
    const stepEnd = Math.min(to, soc + stepPct);
    const fraction = (stepEnd - soc) / stepPct;
    const powerKw = powerAtSoc(vehicle, soc + (stepEnd - soc) / 2, stationPowerKw, temperatureC);
    if (powerKw <= 0.1) break;

    const stepMin = ((energyPerStepKwh * fraction) / (powerKw * CHARGING_EFFICIENCY)) * 60;
    if (durationMin + stepMin > maxDurationMin) {
      const remainingMin = maxDurationMin - durationMin;
      const partial = remainingMin / stepMin;
      soc += (stepEnd - soc) * partial;
      durationMin = maxDurationMin;
      break;
    }
    durationMin += stepMin;
    soc = stepEnd;
  }

  const energyAddedKwh = (vehicle.batteryKwh * (soc - from)) / 100;
  const averagePowerKw = durationMin > 0 ? (energyAddedKwh / (durationMin / 60)) : 0;
  return { durationMin, energyAddedKwh, averagePowerKw, endSocPct: soc };
}

/**
 * SoC, до якого варто заряджатись, щоб доїхати з потрібним запасом.
 * Округлюємо вгору до 1 %, бо планувати «до 43.7 %» безглуздо.
 */
export function requiredSocPct(
  vehicle: Vehicle,
  energyNeededKwh: number,
  reserveSocPct: number,
): number {
  const needPct = (energyNeededKwh / vehicle.batteryKwh) * 100;
  return Math.min(100, Math.ceil(needPct + reserveSocPct));
}
