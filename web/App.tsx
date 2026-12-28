import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type AuthUser,
  type Bbox,
  type NetworkInfo,
  type PlanStage,
  type SavedRouteSummary,
} from './api';
import { MapView } from './components/MapView';
import { WaypointInput } from './components/WaypointInput';
import { PlanSummary, fmtDuration } from './components/PlanSummary';
import { Filters } from './components/Filters';
import { VehiclePicker } from './components/VehiclePicker';
import { AuthDialog } from './components/AuthDialog';
import { StationLayer } from './components/StationLayer';
import { StationDetails } from './components/StationDetails';
import {
  loadLocalPrefs,
  loadMapNetworks,
  loadSheetCollapsed,
  saveLocalPrefs,
  saveMapNetworks,
  saveSheetCollapsed,
} from './lib/prefs';
import { remainingVia } from './lib/progress';
import { clearRouteLink, decodeRouteLink, encodeRouteLink } from './lib/share';
import type {
  PlanFilters,
  PlanRequest,
  PlanResponse,
  RoutePlan as RoutePlanView,
  Station,
  Vehicle,
  Waypoint,
} from '../src/types';

/** Що саме зараз робить сервер. Етапи справжні, не вигаданий відсоток. */
const STAGE_LABELS: Record<PlanStage, string> = {
  route: 'Шукаю дорогу…',
  stations: 'Підбираю зарядки…',
  alternatives: 'Рахую інші варіанти…',
  tollFree: 'Шукаю обхід платних…',
  cached: 'Готую збережений розрахунок…',
};

/** Авто, з яким рахуємо, поки користувач не обрав інше. */
const DEFAULT_VEHICLE_ID = 'tesla-model-s-70d-2015';

/**
 * Висота нижньої панелі на телефоні: смужка з кнопкою, половина екрана або
 * майже весь екран. На широких екранах панель бічна і це значення ні на що не впливає.
 */
type SheetState = 'peek' | 'half' | 'full';

const DEFAULT_FILTERS: PlanFilters = {
  connectors: [],
  excludedNetworkIds: [],
  preferredNetworkIds: [],
  chargingStrategy: 'balanced',
  freeOnly: false,
  minPowerKw: 22,
  reserveSocPct: 10,
  maxDetourKm: 5,
  avoidTolls: false,
  useLiveWeather: true,
  temperatureC: 15,
};

const pointsKey = (points: Waypoint[]): string =>
  points.map((p) => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`).join('|');

export function App() {
  // Локальні налаштування читаємо синхронно, ще до першого рендера: інакше
  // обране авто на мить блимне дефолтним, поки їде запит за серверними.
  const local = useMemo(() => loadLocalPrefs(), []);

  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [vehicle, setVehicle] = useState<Vehicle | null>(local?.vehicle ?? null);
  const [networks, setNetworks] = useState<NetworkInfo[]>([]);

  const [slots, setSlots] = useState<(Waypoint | null)[]>([null, null]);
  const [startSocPct, setStartSocPct] = useState(local?.startSocPct ?? 90);
  const [targetSocPct, setTargetSocPct] = useState(local?.targetSocPct ?? 10);
  const [filters, setFilters] = useState<PlanFilters>({
    ...DEFAULT_FILTERS,
    ...(local?.filters ?? {}),
  });

  const [planned, setPlanned] = useState<{ key: string; data: PlanResponse } | null>(null);
  const [variant, setVariant] = useState<string>('primary');

  const [pickMode, setPickMode] = useState(false);
  const [sheet, setSheet] = useState<SheetState>(() => (loadSheetCollapsed() ? 'peek' : 'half'));
  const dragStartY = useRef<number | null>(null);
  /** Жест уже змінив висоту — клік, що прилетить слідом, треба пропустити. */
  const draggedRef = useRef(false);
  const errorRef = useRef<HTMLDivElement>(null);
  /**
   * Висота, яку обрав сам користувач, — її й пам'ятаємо. Автоматичні зміни
   * (після розрахунку, під час постановки точок) ідуть повз, через setSheet.
   */
  const chooseSheet = (next: SheetState) => {
    setSheet(next);
    saveSheetCollapsed(next === 'peek');
  };
  /** Станції, які користувач сам призначив зупинками на мапі. */
  const [forcedStationIds, setForcedStationIds] = useState<number[]>([]);
  const [selectedStation, setSelectedStation] = useState<Station | null>(null);
  /** Станції, відкинуті кнопкою «Інша зарядка». */
  const [excludedStationIds, setExcludedStationIds] = useState<number[]>([]);
  // Проїхане прив'язане до точки, звідки перераховували: інший старт — інша поїздка.
  const [driven, setDriven] = useState<{ at: string; km: number }>({ at: '', km: 0 });

  /**
   * Додати або прибрати обов'язкову зупинку. Маршрут перебудовується не одразу:
   * користувач може обрати кілька станцій, а тоді натиснути «Прокласти».
   */
  const toggleForcedStation = useCallback((id: number) => {
    setForcedStationIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }, []);
  const [showAlternatives, setShowAlternatives] = useState(false);
  const [showStations, setShowStations] = useState(false);
  // Мережі для шару на мапі — окремо від улюблених у фільтрах.
  const [mapNetworkIds, setMapNetworkIds] = useState<number[]>(loadMapNetworks);
  const [mapFreeOnly, setMapFreeOnly] = useState(false);
  const [browseStations, setBrowseStations] = useState<Station[]>([]);
  const [bbox, setBbox] = useState<Bbox | null>(null);
  const [planning, setPlanning] = useState(false);
  const [stage, setStage] = useState<PlanStage | null>(null);
  const [stationsTruncated, setStationsTruncated] = useState(false);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [user, setUser] = useState<AuthUser | null>(null);
  const [showAuth, setShowAuth] = useState(false);
  const [saved, setSaved] = useState<SavedRouteSummary[]>([]);

  // Маршрут із посилання. Читаємо один раз: далі стан живе своїм життям.
  const shared = useMemo(() => decodeRouteLink(), []);

  /**
   * Налаштування, взяті з чужого посилання чи збереженого маршруту. Поки людина
   * їх не міняє, вони не стають її власними.
   */
  const borrowedRef = useRef<{ json: string; seen: boolean } | null>(null);
  /** Налаштування акаунту не мають перебити щойно відкрите посилання. */
  const keepSharedRef = useRef(shared !== null);

  useEffect(() => {
    if (!shared) return;
    borrowedRef.current = { seen: false, json: JSON.stringify({
      vehicle: shared.vehicle,
      startSocPct: shared.startSocPct,
      targetSocPct: shared.targetSocPct,
      filters: { ...DEFAULT_FILTERS, ...shared.filters },
    }) };
    setSlots(shared.waypoints);
    setVehicle(shared.vehicle);
    setStartSocPct(shared.startSocPct);
    setTargetSocPct(shared.targetSocPct);
    setFilters({ ...DEFAULT_FILTERS, ...shared.filters });
    setForcedStationIds(shared.forcedStationIds ?? []);
    setExcludedStationIds(shared.excludedStationIds ?? []);
    clearRouteLink();
  }, [shared]);

  useEffect(() => {
    api.vehicles().then((list) => {
      setVehicles(list);
      setVehicle((cur) => cur ?? list.find((v) => v.id === DEFAULT_VEHICLE_ID) ?? list[0] ?? null);
    }).catch((e: Error) => setError(e.message));

    api.networks().then(setNetworks).catch(() => setNetworks([]));
    api.me().then(setUser).catch(() => setUser(null));
  }, []);

  // Поки серверні налаштування не підвантажились, зберігати не можна:
  // інакше перший же рендер затре їх локальними.
  const hydratedRef = useRef(false);

  useEffect(() => {
    if (!user) {
      // Анонім працює на локальних налаштуваннях — вони вже застосовані.
      hydratedRef.current = true;
      return;
    }
    let cancelled = false;
    api
      .prefs()
      .then((p) => {
        if (cancelled || !p) return;
        if (keepSharedRef.current) {
          keepSharedRef.current = false;
          return;
        }
        // Налаштування акаунту головніші за локальні: користувач міг зайти
        // з іншого пристрою, і саме акаунт має бути джерелом правди.
        if (p.vehicle) setVehicle(p.vehicle);
        setStartSocPct(p.startSocPct);
        setTargetSocPct(p.targetSocPct);
        setFilters({ ...DEFAULT_FILTERS, ...p.filters });
      })
      .catch(() => {
        // Немає налаштувань або мережа впала — лишаємось на локальних.
      })
      .finally(() => {
        if (!cancelled) hydratedRef.current = true;
      });

    return () => {
      cancelled = true;
    };
  }, [user]);

  // Зберігаємо вибір авто, рівні заряду й фільтри. Точки маршруту не чіпаємо —
  // це разова поїздка, а не налаштування.
  useEffect(() => {
    if (!hydratedRef.current || !vehicle) return;
    const prefs = { vehicle, startSocPct, targetSocPct, filters };
    const borrowed = borrowedRef.current;
    if (borrowed?.json === JSON.stringify(prefs)) {
      borrowed.seen = true;
      return;
    }
    // Людина щось змінила — тепер це вже її вибір.
    if (borrowed?.seen) borrowedRef.current = null;
    saveLocalPrefs(prefs);

    if (!user) return;
    // Повзунки заряду смикають цей ефект десятки разів — шлемо на сервер із паузою.
    const timer = setTimeout(() => {
      api.savePrefs(prefs).catch(() => {
        // Не збереглось на сервері — локальна копія все одно є.
      });
    }, 1200);

    return () => clearTimeout(timer);
  }, [vehicle, startSocPct, targetSocPct, filters, user]);

  const refreshSaved = useCallback(() => {
    if (!user) {
      setSaved([]);
      return;
    }
    api.savedRoutes().then(setSaved).catch(() => setSaved([]));
  }, [user]);

  useEffect(refreshSaved, [refreshSaved]);

  const waypoints = useMemo(() => slots.filter((s): s is Waypoint => s !== null), [slots]);

  // Розрахунок показуємо лише для тих точок, для яких його зроблено.
  const result = planned && planned.key === pointsKey(waypoints) ? planned.data : null;

  // Адреси спершу шукаємо біля вже заданої точки, інакше — біля того, що на екрані.
  // Дрібний масштаб не говорить, де людина, тому тоді без підказки.
  const searchNear =
    waypoints[0] ??
    (bbox && bbox.maxLon - bbox.minLon < 10
      ? { lat: (bbox.minLat + bbox.maxLat) / 2, lon: (bbox.minLon + bbox.maxLon) / 2 }
      : null);

  /**
   * Шар станцій на мапі. Показуємо мережі, обрані як улюблені; якщо жодної
   * не обрано — усі, що влазять у ліміт. Запит іде на кожен рух мапи, тому
   * вимкнений шар не має коштувати нічого.
   */
  useEffect(() => {
    if (!showStations || !bbox) {
      setBrowseStations([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .stations(bbox, mapNetworkIds, mapFreeOnly ? 2 : filters.minPowerKw, mapFreeOnly)
        .then((r) => {
          if (cancelled) return;
          setBrowseStations(r.stations);
          setStationsTruncated(r.truncated);
        })
        .catch(() => {
          if (cancelled) return;
          setBrowseStations([]);
          setStationsTruncated(false);
        });
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [showStations, bbox, mapNetworkIds, mapFreeOnly, filters.minPowerKw]);

  useEffect(() => saveMapNetworks(mapNetworkIds), [mapNetworkIds]);

  /**
   * Клік по мапі заповнює перший порожній слот, а якщо порожніх немає —
   * додає проміжну точку перед фінішем. Назву тягнемо зворотним геокодуванням,
   * але точка стає на місце одразу: чекати на мережу заради підпису безглуздо.
   */
  const pickPoint = useCallback((lat: number, lon: number) => {
    const placeholder: Waypoint = { lat, lon, name: `${lat.toFixed(4)}, ${lon.toFixed(4)}` };
    let targetIndex = -1;

    setSlots((prev) => {
      const emptyIndex = prev.findIndex((s) => s === null);
      if (emptyIndex !== -1) {
        targetIndex = emptyIndex;
        return prev.map((s, i) => (i === emptyIndex ? placeholder : s));
      }
      targetIndex = prev.length - 1;
      return [...prev.slice(0, -1), placeholder, prev[prev.length - 1]!];
    });

    void api
      .reverse(lat, lon)
      .then((named) => {
        setSlots((prev) =>
          prev.map((s, i) =>
            i === targetIndex && s?.lat === lat && s?.lon === lon ? named : s,
          ),
        );
      })
      .catch(() => {
        // Назва не критична — координати вже показані.
      });
  }, []);

  /** Поставити поточне місцеположення стартовою точкою. */
  const useMyLocation = useCallback(() => {
    if (!navigator.geolocation) {
      setError('Браузер не підтримує геолокацію');
      return;
    }
    setLocating(true);
    setError(null);

    navigator.geolocation.getCurrentPosition(
      async ({ coords }) => {
        const { latitude: lat, longitude: lon } = coords;
        const placeholder: Waypoint = { lat, lon, name: `${lat.toFixed(4)}, ${lon.toFixed(4)}` };
        setSlots((prev) => prev.map((s, i) => (i === 0 ? placeholder : s)));
        try {
          const named = await api.reverse(lat, lon);
          setSlots((prev) => prev.map((s, i) => (i === 0 ? named : s)));
        } catch {
          // Назва не критична — координати вже стоять.
        } finally {
          setLocating(false);
        }
      },
      (err) => {
        setLocating(false);
        setError(
          err.code === err.PERMISSION_DENIED
            ? 'Доступ до геолокації заборонено — дозвольте його в налаштуваннях браузера'
            : 'Не вдалося визначити місцеположення',
        );
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
    );
  }, []);

  const movePoint = useCallback((index: number, lat: number, lon: number) => {
    const placeholder: Waypoint = { lat, lon, name: `${lat.toFixed(4)}, ${lon.toFixed(4)}` };
    // waypoints — це slots без порожніх, тому індекс маркера треба перевести в індекс слота.
    setSlots((prev) => {
      const filledIndexes = prev.map((s, i) => (s ? i : -1)).filter((i) => i !== -1);
      const slotIndex = filledIndexes[index];
      if (slotIndex === undefined) return prev;
      return prev.map((s, i) => (i === slotIndex ? placeholder : s));
    });

    void api
      .reverse(lat, lon)
      .then((named) => {
        setSlots((prev) =>
          prev.map((s) => (s?.lat === lat && s?.lon === lon ? named : s)),
        );
      })
      .catch(() => {});
  }, []);
  const canPlan = waypoints.length >= 2 && vehicle !== null && !planning;

  const drivenKm = slots[0] && driven.at === pointsKey([slots[0]]) ? driven.km : 0;

  const buildRequest = (): PlanRequest | null => {
    if (!vehicle || waypoints.length < 2) return null;
    return {
      waypoints,
      vehicle,
      startSocPct,
      targetSocPct,
      filters,
      forcedStationIds,
      excludedStationIds,
      drivenKm,
    };
  };

  const runPlan = async (patch: Partial<PlanRequest> = {}) => {
    const base = buildRequest();
    const req = base && { ...base, ...patch };
    if (!req || planning) return;
    setPlanning(true);
    // Звільняємо мапу одразу: там з'явиться маршрут, а етапи видно й на кнопці смужки.
    setSheet('peek');
    setStage(null);
    setError(null);
    try {
      const res = await api.planWithProgress(req, setStage);
      setPlanned({ key: pointsKey(req.waypoints), data: res });
      setVariant('primary');
    } catch (e) {
      setError((e as Error).message);
      setPlanned(null);
      setSheet('half');
    } finally {
      setPlanning(false);
      setStage(null);
    }
  };

  const save = async () => {
    const req = buildRequest();
    if (!req) return;
    const name = window.prompt(
      'Назва маршруту',
      `${req.waypoints[0]!.name ?? 'Старт'} → ${req.waypoints[req.waypoints.length - 1]!.name ?? 'Фініш'}`,
    );
    if (!name) return;
    try {
      await api.saveRoute(name, req, result);
      refreshSaved();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const swapStop = (stationId: number) => {
    const excluded = [...excludedStationIds, stationId];
    const forced = forcedStationIds.filter((id) => id !== stationId);
    setExcludedStationIds(excluded);
    setForcedStationIds(forced);
    void runPlan({ excludedStationIds: excluded, forcedStationIds: forced });
  };

  /** Перерахунок у дорозі: старт тут, із тим зарядом, що є зараз. */
  const replanFromHere = () => {
    if (!shownPlan || !vehicle) return;
    const answer = window.prompt('Скільки зараз заряду, %?', '50');
    if (answer === null) return;
    const soc = Math.round(Number(answer.replace('%', '').trim()));
    if (!(soc >= 1 && soc <= 100)) {
      setError('Вкажіть заряд числом від 1 до 100');
      return;
    }
    if (!navigator.geolocation) {
      setError('Браузер не підтримує геолокацію');
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        setLocating(false);
        const here: Waypoint = { lat: coords.latitude, lon: coords.longitude, name: 'Я тут' };
        const rest = remainingVia(shownPlan.geometry, here, waypoints.slice(1, -1));
        const next = [here, ...rest.via, waypoints[waypoints.length - 1]!];
        const km = drivenKm + rest.drivenKm;
        // Поточний заряд — разовий, він не стає налаштуванням «за замовчуванням».
        borrowedRef.current = {
          seen: false,
          json: JSON.stringify({ vehicle, startSocPct: soc, targetSocPct, filters }),
        };
        setSlots(next);
        setStartSocPct(soc);
        setDriven({ at: pointsKey([here]), km });
        void runPlan({ waypoints: next, startSocPct: soc, drivenKm: km });
      },
      () => {
        setLocating(false);
        setError('Не вдалося визначити місцеположення');
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    );
  };

  const [shareLabel, setShareLabel] = useState('Поділитись');

  const share = async () => {
    const req = buildRequest();
    if (!req) return;
    const link = encodeRouteLink(req);
    const title = `${req.waypoints[0]?.name ?? 'Старт'} → ${req.waypoints[req.waypoints.length - 1]?.name ?? 'Фініш'}`;

    // На телефоні системний «поділитись» зручніший за копіювання в буфер.
    if (navigator.share) {
      try {
        await navigator.share({ title, url: link });
        return;
      } catch {
        // Користувач закрив вікно або система відмовила — падаємо на буфер.
      }
    }
    try {
      await navigator.clipboard.writeText(link);
      setShareLabel('Скопійовано ✓');
      setTimeout(() => setShareLabel('Поділитись'), 2000);
    } catch {
      setError('Не вдалося скопіювати посилання');
    }
  };

  const openSaved = async (id: string) => {
    try {
      const row = await api.savedRoute(id);
      const restored = { ...DEFAULT_FILTERS, ...row.request.filters };
      borrowedRef.current = { seen: false, json: JSON.stringify({
        vehicle: row.request.vehicle,
        startSocPct: row.request.startSocPct,
        targetSocPct: row.request.targetSocPct,
        filters: restored,
      }) };
      setForcedStationIds(row.request.forcedStationIds ?? []);
      setExcludedStationIds(row.request.excludedStationIds ?? []);
      setDriven({
        at: pointsKey(row.request.waypoints.slice(0, 1)),
        km: row.request.drivenKm ?? 0,
      });
      setSlots(row.request.waypoints);
      setVehicle(row.request.vehicle);
      setStartSocPct(row.request.startSocPct);
      setTargetSocPct(row.request.targetSocPct);
      setFilters(restored);
      setPlanned(row.plan ? { key: pointsKey(row.request.waypoints), data: row.plan } : null);
      setVariant('primary');
      setSheet('peek');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const variants = useMemo(() => {
    if (!result) return [];
    const list: { id: string; label: string; plan: RoutePlanView }[] = [
      { id: 'primary', label: 'Основний', plan: result.primary },
    ];
    if (result.tollFree) {
      list.push({ id: 'tollFree', label: 'Без платних доріг', plan: result.tollFree });
    }
    result.alternatives.forEach((p, i) => {
      list.push({ id: `alt${i}`, label: `Варіант ${i + 2}`, plan: p });
    });
    return list;
  }, [result]);

  const shownPlan =
    variants.find((v) => v.id === variant)?.plan ?? result?.primary ?? null;

  // Банер помилки стоїть під кнопкою, тобто поза видимою частиною панелі.
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: 'center' });
  }, [error]);

  const startName = slots[0]?.name?.split(',')[0];
  const endName = slots[slots.length - 1]?.name?.split(',')[0];

  const planButtonContent = (idleLabel: string) =>
    planning ? (
      <>
        <span className="spinner" />
        <span className="stage-label">{STAGE_LABELS[stage ?? 'route']}</span>
      </>
    ) : (
      idleLabel
    );

  return (
    <div className={`app sheet-${sheet}`}>
      <aside className="sidebar">
        <div
          className="sheet-bar"
          onPointerDown={(e) => {
            dragStartY.current = e.clientY;
            draggedRef.current = false;
          }}
          onPointerMove={(e) => {
            // Захоплюємо вказівник лише коли це вже жест: інакше звичайний клік
            // по кнопці всередині смужки до неї не дійде.
            const start = dragStartY.current;
            if (start !== null && Math.abs(e.clientY - start) > 10) {
              e.currentTarget.setPointerCapture(e.pointerId);
            }
          }}
          onPointerUp={(e) => {
            const start = dragStartY.current;
            dragStartY.current = null;
            if (start === null) return;
            const dy = e.clientY - start;
            if (Math.abs(dy) < 30) return;
            draggedRef.current = true;
            if (dy < 0) chooseSheet(sheet === 'peek' ? 'half' : 'full');
            else chooseSheet(sheet === 'full' ? 'half' : 'peek');
          }}
          onPointerCancel={() => {
            dragStartY.current = null;
          }}
          onClickCapture={(e) => {
            if (!draggedRef.current) return;
            draggedRef.current = false;
            e.stopPropagation();
          }}
        >
          <button
            type="button"
            className="sheet-handle"
            aria-label={sheet === 'peek' ? 'Розгорнути панель' : 'Згорнути панель'}
            aria-expanded={sheet !== 'peek'}
            onClick={() => chooseSheet(sheet === 'peek' ? 'half' : 'peek')}
          />
          <div className="sheet-row">
            <button type="button" className="sheet-info" onClick={() => chooseSheet('half')}>
              <strong>
                {shownPlan
                  ? `${fmtDuration(shownPlan.totalDurationMin)} · ${Math.round(shownPlan.totalDistanceKm)} км`
                  : startName || endName
                    ? `${startName ?? '…'} → ${endName ?? '…'}`
                    : 'Маршрут'}
              </strong>
              <span className="muted">
                {shownPlan
                  ? `Зупинок: ${shownPlan.stops.length} · деталі ▴`
                  : 'Адреси та налаштування ▴'}
              </span>
            </button>
            <button type="button" className="btn btn-primary" disabled={!canPlan} onClick={() => void runPlan()}>
              {planButtonContent('Прокласти')}
            </button>
          </div>
        </div>

        <div className="topbar">
          <div className="brand">
            <span>⚡</span> eplan
            <span className="version" title={`Коміт ${__COMMIT_HASH__}`}>
              v{__APP_VERSION__}
            </span>
          </div>
          <button type="button" className="btn sheet-collapse" onClick={() => chooseSheet('peek')}>
            Згорнути ▾
          </button>
          {user ? (
            <>
              <span className="muted" title={user.email}>
                {user.email.split('@')[0]}
              </span>
              <button
                className="btn-plain"
                onClick={async () => {
                  await api.logout();
                  setUser(null);
                }}
              >
                Вийти
              </button>
            </>
          ) : (
            <button className="btn" onClick={() => setShowAuth(true)}>
              Увійти
            </button>
          )}
        </div>

        <div
          className="sidebar-scroll"
          onFocus={(e) => {
            // Клавіатура забирає пів екрана — поле з підказками має бути зверху.
            if (e.target.matches('input[type="text"], input[type="number"]')) setSheet('full');
          }}
        >
          <div className="section">
            <h2>Маршрут</h2>
            {slots.map((slot, i) => (
              <div className="waypoint" key={i}>
                <span className="waypoint-dot">
                  {i === 0 ? 'A' : i === slots.length - 1 ? 'B' : i}
                </span>
                <WaypointInput
                  value={slot}
                  near={searchNear}
                  placeholder={
                    i === 0 ? 'Звідки' : i === slots.length - 1 ? 'Куди' : 'Проміжна точка'
                  }
                  onChange={(w) => {
                    setSlots((prev) => prev.map((s, idx) => (idx === i ? w : s)));
                    if (w) {
                      (document.activeElement as HTMLElement | null)?.blur();
                      setSheet('half');
                    }
                  }}
                />
                {i === 0 && (
                  <button
                    className="btn-plain"
                    title="Моє місцеположення"
                    aria-label="Моє місцеположення"
                    disabled={locating}
                    onClick={useMyLocation}
                  >
                    {locating ? <span className="spinner" /> : '◎'}
                  </button>
                )}
                {slots.length > 2 && (
                  <button
                    className="btn-plain"
                    title="Прибрати точку"
                    onClick={() => setSlots((prev) => prev.filter((_, idx) => idx !== i))}
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
            {slots.length < 10 && (
              <button
                className="btn"
                onClick={() =>
                  // Нова точка стає передостанньою: фініш завжди лишається внизу.
                  setSlots((prev) => [...prev.slice(0, -1), null, prev[prev.length - 1]!])
                }
              >
                + Проміжна точка
              </button>
            )}
            {/* Підпис — умова безкоштовного тарифу геокодера. */}
            <a
              className="muted"
              href="https://www.geoapify.com/"
              target="_blank"
              rel="noreferrer"
            >
              Пошук адрес: Powered by Geoapify
            </a>
          </div>

          {vehicle && (
            <VehiclePicker vehicles={vehicles} value={vehicle} onChange={setVehicle} />
          )}

          <div className="section">
            <h2>Заряд</h2>
            <div className="field">
              <label htmlFor="soc-start">Старт: {startSocPct} %</label>
              <input
                id="soc-start"
                type="range"
                min={1}
                max={100}
                value={startSocPct}
                onChange={(e) => setStartSocPct(Number(e.target.value))}
              />
            </div>
            <div className="field">
              <label htmlFor="soc-target">Мінімум на фініші: {targetSocPct} %</label>
              <input
                id="soc-target"
                type="range"
                min={0}
                max={90}
                value={targetSocPct}
                onChange={(e) => setTargetSocPct(Number(e.target.value))}
              />
            </div>
          </div>

          {vehicle && (
            <Filters
              filters={filters}
              networks={networks}
              vehicleConnectors={vehicle.connectors}
              onChange={(patch) => setFilters((f) => ({ ...f, ...patch }))}
            />
          )}

          <button className="btn btn-primary btn-block plan-button" disabled={!canPlan} onClick={() => void runPlan()}>
            {planButtonContent('Прокласти маршрут')}
          </button>

          {error && (
            <div className="banner banner-error" ref={errorRef}>
              {error}
            </div>
          )}

          {variants.length > 1 && (
            <div className="tabs">
              {variants.map((v) => (
                <button
                  key={v.id}
                  aria-selected={variant === v.id}
                  title={`${Math.round(v.plan.totalDurationMin / 60)} год · ${Math.round(v.plan.totalDistanceKm)} км`}
                  onClick={() => setVariant(v.id)}
                >
                  {v.label}
                </button>
              ))}
            </div>
          )}

          {shownPlan && <PlanSummary
              plan={shownPlan}
              temperatureC={result?.temperatureC}
              onSwapStop={swapStop}
            />}

          {shownPlan && (
            <button type="button" className="btn btn-block" disabled={locating} onClick={replanFromHere}>
              ◎ Перерахувати звідси
            </button>
          )}

          {excludedStationIds.length > 0 && (
            <button type="button" className="btn-plain" onClick={() => setExcludedStationIds([])}>
              Відкинуто зарядок: {excludedStationIds.length} — повернути
            </button>
          )}

          {shownPlan && (
            <div className="row">
              <button className="btn" onClick={share}>
                {shareLabel}
              </button>
              {user && (
                <button className="btn" onClick={save}>
                  Зберегти маршрут
                </button>
              )}
            </div>
          )}

          {user && saved.length > 0 && (
            <details className="section collapsible">
              <summary>Збережені маршрути ({saved.length})</summary>
              {saved.map((r) => (
                <div className="saved-item" key={r.id}>
                  <button className="name" onClick={() => openSaved(r.id)} title={r.name}>
                    {r.name}
                  </button>
                  <button
                    className="btn-plain"
                    title="Перейменувати"
                    onClick={async () => {
                      const name = window.prompt('Нова назва маршруту', r.name);
                      if (!name || name.trim() === r.name) return;
                      try {
                        await api.renameRoute(r.id, name);
                        refreshSaved();
                      } catch (e) {
                        setError((e as Error).message);
                      }
                    }}
                  >
                    ✎
                  </button>
                  <button
                    className="btn-plain"
                    title="Видалити"
                    onClick={async () => {
                      if (!window.confirm(`Видалити «${r.name}»?`)) return;
                      await api.deleteRoute(r.id);
                      refreshSaved();
                    }}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </details>
          )}
        </div>
      </aside>

      <div className="map-wrap">
        <MapView
          plan={shownPlan}
          waypoints={waypoints}
          browseStations={browseStations}
          onViewportChange={setBbox}
          alternatives={showAlternatives ? shownPlan?.nearbyStations ?? [] : []}
          forcedStationIds={forcedStationIds}
          onSelectStation={setSelectedStation}
          pickMode={pickMode}
          onPickPoint={pickPoint}
          onMovePoint={movePoint}
        />

        {selectedStation && (
          <StationDetails
            station={selectedStation}
            forced={forcedStationIds.includes(selectedStation.id)}
            onToggleForced={toggleForcedStation}
            onClose={() => setSelectedStation(null)}
          />
        )}

        {pickMode && (
          <div className="map-hint">Торкніться мапи, щоб поставити точку маршруту</div>
        )}

        <div className="map-toggles">
          <button
            className={`map-toggle${pickMode ? ' on' : ''}`}
            onClick={() => {
              // Ставити точки зручно лише на великій мапі.
              if (!pickMode) setSheet('peek');
              setPickMode(!pickMode);
            }}
          >
            {pickMode ? '✓ Ставлю точки' : '＋ Точка на мапі'}
          </button>
          <button
            className={`map-toggle${showStations ? ' on' : ''}`}
            onClick={() => setShowStations((v) => !v)}
            title="Показати станції на мапі та обрати мережі"
          >
            {showStations ? '✓ Станції' : '○ Станції'}
            {showStations && mapNetworkIds.length > 0 && ` · ${mapNetworkIds.length} мереж`}
          </button>

          {shownPlan && (
            <button
              className={`map-toggle${showAlternatives ? ' on' : ''}`}
              onClick={() => setShowAlternatives((v) => !v)}
              title="Інші зарядки вздовж маршруту — можна зробити зупинкою"
            >
              {showAlternatives ? '✓ Альтернативи' : '○ Альтернативи'}
              {showAlternatives && ` · ${shownPlan.nearbyStations.length}`}
            </button>
          )}

          {forcedStationIds.length > 0 && (
            <button
              className="map-toggle on"
              onClick={() => setForcedStationIds([])}
              title="Прибрати всі зупинки, обрані вручну"
            >
              ★ Мої зупинки · {forcedStationIds.length} ✕
            </button>
          )}
        </div>

        {showStations && (
          <StationLayer
            networks={networks}
            selected={mapNetworkIds}
            count={browseStations.length}
            truncated={stationsTruncated}
            freeOnly={mapFreeOnly}
            onChange={setMapNetworkIds}
            onFreeOnlyChange={setMapFreeOnly}
            onClose={() => setShowStations(false)}
          />
        )}
      </div>

      {showAuth && (
        <AuthDialog
          onClose={() => setShowAuth(false)}
          onAuth={(u) => setUser(u)}
        />
      )}
    </div>
  );
}
