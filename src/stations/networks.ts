import type { Env } from '../types';

/**
 * Список мереж із кількістю станцій.
 *
 * Підрахунок перебирає всю таблицю станцій. Коли він ішов на кожне відкриття
 * сайту, кілька десятків заходів вичерпували денний ліміт читання D1. Тепер —
 * раз на добу, а коли база відмовила, віддаємо попередній список.
 */
const KEY = 'networks:v1';
const FRESH_MS = 24 * 3600 * 1000;

interface Cached {
  at: number;
  rows: unknown[];
}

export async function listNetworks(env: Env, now = Date.now()): Promise<unknown[]> {
  const cached = await env.CACHE.get<Cached>(KEY, 'json');
  if (cached && now - cached.at < FRESH_MS) return cached.rows;

  try {
    const { results } = await env.DB.prepare(
      `SELECT n.id, n.name, COUNT(s.id) AS station_count
       FROM networks n JOIN stations s ON s.network_id = n.id
       GROUP BY n.id HAVING station_count > 0
       ORDER BY station_count DESC`,
    ).all();
    await env.CACHE.put(KEY, JSON.stringify({ at: now, rows: results ?? [] }));
    return results ?? [];
  } catch (err) {
    if (cached) return cached.rows;
    throw err;
  }
}
