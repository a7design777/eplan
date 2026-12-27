import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { LatLon, Waypoint } from '../../src/types';

interface Props {
  value: Waypoint | null;
  placeholder: string;
  /** Біля чого шукати насамперед. */
  near?: LatLon | null;
  onChange: (w: Waypoint | null) => void;
}

/** Поле адреси з підказками. Пошук стартує лише після паузи в наборі. */
export function WaypointInput({ value, placeholder, near, onChange }: Props) {
  const [query, setQuery] = useState(value?.name ?? '');
  const [options, setOptions] = useState<Waypoint[]>([]);
  const [open, setOpen] = useState(false);
  /** Запит, на який уже є відповідь: раніше «нічого не знайдено» казати рано. */
  const [answered, setAnswered] = useState('');
  const [loading, setLoading] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const pickedRef = useRef(value?.name ?? '');

  // Через ref: рух мапи не має перезапускати вже набраний пошук.
  const nearRef = useRef(near);
  nearRef.current = near;

  useEffect(() => {
    setQuery(value?.name ?? '');
    pickedRef.current = value?.name ?? '';
  }, [value]);

  useEffect(() => {
    // Не шукаємо те, що користувач щойно обрав зі списку.
    if (query.trim().length < 3 || query === pickedRef.current) {
      setOptions([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const results = await api.geocode(query, nearRef.current);
        if (!cancelled) {
          setOptions(results);
          setAnswered(query);
          setOpen(true);
        }
      } catch {
        if (!cancelled) setOptions([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 350);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  /** Повний пошук (з вулицями) — лише на явну дію, не під час набору. */
  const submit = async () => {
    const q = query.trim();
    if (q.length < 3) return;
    setLoading(true);
    try {
      setOptions(await api.geocode(q, nearRef.current, true));
      setAnswered(query);
      setOpen(true);
    } catch {
      setOptions([]);
    } finally {
      setLoading(false);
    }
  };

  const pick = (w: Waypoint) => {
    pickedRef.current = w.name ?? '';
    setQuery(w.name ?? '');
    setOptions([]);
    setOpen(false);
    onChange(w);
  };

  return (
    <div className="suggest" ref={boxRef}>
      <input
        type="text"
        enterKeyHint="search"
        onKeyDown={(e) => {
          if (e.key === 'Enter') void submit();
        }}
        value={query}
        placeholder={placeholder}
        onChange={(e) => {
          setQuery(e.target.value);
          if (e.target.value.trim() === '') onChange(null);
        }}
        onFocus={() => setOpen(true)}
        aria-label={placeholder}
      />
      {open && !loading && answered === query && query !== pickedRef.current && (
        <ul className="suggest-list">
          {options.map((o, i) => (
            <li key={`${o.lat},${o.lon},${i}`}>
              <button type="button" onClick={() => pick(o)}>
                {o.name}
              </button>
            </li>
          ))}
          <li>
            <button type="button" onClick={() => void submit()}>
              🔎 {options.length === 0 ? 'Нічого не знайдено. ' : ''}Шукати вулиці й адреси
            </button>
          </li>
        </ul>
      )}
      {loading && query.length >= 3 && (
        <span className="muted" style={{ position: 'absolute', right: 10, top: 10 }}>
          <span className="spinner" />
        </span>
      )}
    </div>
  );
}
