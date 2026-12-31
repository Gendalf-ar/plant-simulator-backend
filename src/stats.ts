import type { DatabaseSync } from 'node:sqlite';
import { GOODS } from './goods.ts';

const DAY_MS = 24 * 3600 * 1000;
/** Дни считаются по Гринвичу */
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const share = (part: number, whole: number) => (whole ? `${part} из ${whole} (${Math.round((part / whole) * 100)}%)` : 'пока неизвестно');

/** Группы уровней на странице владельца */
const LEVEL_GROUPS = [[1, 2], [3, 5], [6, 9], [10, 14], [15, 19], [20, 24], [25, null]] as const;
const DAYS_SHOWN = 14;
/** Кто не заходил столько дней, тот считается ушедшим */
const GONE_DAYS = 7;

export interface StatsReport {
  total: number;
  week: number;
  month: number;
  cheaters: number;
  days: { day: string; players: number; newcomers: number; harvests: number; earned: number; spent: number }[];
  /** Сколько новичков вернулось и сколько их было */
  nextDay: { back: number; of: number };
  inWeek: { back: number; of: number };
  levels: { from: number; to: number | null; players: number; gone: number }[];
  /** Монеты у обычного игрока: у половины больше, у половины меньше */
  medianCoins: number;
  strains: { id: string; count: number }[];
  items: { id: string; players: number }[];
}

/**
 * Статистика для владельца игры: только общие числа, без имён и номеров.
 * По игроку сервер помнит первый и последний день в игре, иначе не узнать, возвращаются ли люди
 */
export const createStats = (db: DatabaseSync) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS visits (
      player_id INTEGER PRIMARY KEY,
      first_day TEXT NOT NULL,
      last_day TEXT NOT NULL,
      -- Сколько урожаев уже учтено
      harvests INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS daily_stats (
      day TEXT PRIMARY KEY,
      players INTEGER NOT NULL DEFAULT 0,
      newcomers INTEGER NOT NULL DEFAULT 0,
      -- Сколько из пришедших вчера и неделю назад зашли в этот день
      back_next_day INTEGER NOT NULL DEFAULT 0,
      back_in_week INTEGER NOT NULL DEFAULT 0,
      harvests INTEGER NOT NULL DEFAULT 0,
      -- Монеты по разнице между записями: заработок и траты внутри одной записи видны только вместе
      earned REAL NOT NULL DEFAULT 0,
      spent REAL NOT NULL DEFAULT 0
    ) STRICT;
    -- Кто играл до появления статистики, тот не новичок
    INSERT OR IGNORE INTO visits
      SELECT player_id, date(saved_at / 1000, 'unixepoch'), date(saved_at / 1000, 'unixepoch'),
        coalesce(CAST(json_extract(data, '$.game.state.profile.totalHarvests') AS INTEGER), 0)
      FROM saves
      -- Одна испорченная запись не должна мешать запуску сервера
      WHERE json_valid(data);
  `);
  // У баз, созданных раньше, колонок с монетами ещё нет
  if (!db.prepare("SELECT 1 FROM pragma_table_info('daily_stats') WHERE name = 'earned'").get()) {
    db.exec('ALTER TABLE daily_stats ADD COLUMN earned REAL NOT NULL DEFAULT 0; ALTER TABLE daily_stats ADD COLUMN spent REAL NOT NULL DEFAULT 0');
  }
  const select = db.prepare('SELECT first_day, last_day, harvests FROM visits WHERE player_id = ?');
  const addVisit = db.prepare('INSERT INTO visits VALUES (?, ?, ?, 0)');
  const setLastDay = db.prepare('UPDATE visits SET last_day = ? WHERE player_id = ?');
  const setHarvests = db.prepare('UPDATE visits SET harvests = ? WHERE player_id = ?');
  const count = db.prepare(`
    INSERT INTO daily_stats (day, players, newcomers, back_next_day, back_in_week, harvests, earned, spent)
    VALUES (:day, :players, :newcomers, :nextDay, :week, :harvests, :earned, :spent)
    ON CONFLICT DO UPDATE SET players = players + :players, newcomers = newcomers + :newcomers,
      back_next_day = back_next_day + :nextDay, back_in_week = back_in_week + :week, harvests = harvests + :harvests,
      earned = earned + :earned, spent = spent + :spent
  `);
  const sum = db.prepare(`
    SELECT coalesce(sum(players), 0) AS players, coalesce(sum(newcomers), 0) AS newcomers, coalesce(sum(back_next_day), 0) AS nextDay,
      coalesce(sum(back_in_week), 0) AS week, coalesce(sum(harvests), 0) AS harvests,
      coalesce(sum(earned), 0) AS earned, coalesce(sum(spent), 0) AS spent
    FROM daily_stats WHERE day BETWEEN ? AND ?
  `);
  const activeSince = db.prepare('SELECT count(*) AS n FROM visits WHERE last_day >= ?');
  const total = db.prepare('SELECT count(*) AS n FROM visits');
  const levels = db.prepare(`
    SELECT count(*) AS n, coalesce(sum(level >= 5), 0) AS five, coalesce(sum(level >= 10), 0) AS ten, coalesce(sum(level >= 18), 0) AS top
    FROM (SELECT json_extract(data, '$.game.state.profile.level') AS level FROM real_saves)
  `);
  const strains = db.prepare(`
    SELECT CAST(json_extract(plant.value, '$.strainId') AS TEXT) AS strain, count(*) AS n
    FROM (
      SELECT value FROM real_saves, json_each(data, '$.plants.state.plants')
      UNION ALL SELECT value FROM real_saves, json_each(data, '$.plants.state.parked')
    ) AS plant
    WHERE json_extract(plant.value, '$.strainId') IS NOT NULL
    GROUP BY strain ORDER BY n DESC, strain LIMIT 5
  `);
  const selectDay = db.prepare('SELECT players, newcomers, harvests, earned, spent FROM daily_stats WHERE day = ?');
  const playerLevels = db.prepare(`
    SELECT CAST(json_extract(data, '$.game.state.profile.level') AS INTEGER) AS level, last_day < ? AS gone
    FROM real_saves JOIN visits USING (player_id)
  `);
  const coins = db.prepare("SELECT CAST(json_extract(data, '$.game.state.profile.coins') AS REAL) AS coins FROM real_saves ORDER BY coins");
  const items = db.prepare(`
    SELECT CAST(json_extract(item.value, '$.id') AS TEXT) AS item_id, count(DISTINCT player_id) AS players
    FROM real_saves AS saves, json_each(saves.data, '$.game.state.inventory') AS item
    WHERE json_extract(item.value, '$.quantity') > 0
    GROUP BY item_id ORDER BY players DESC, item_id
  `);

  const add = (nowMs: number, values: { players?: number; newcomers?: number; nextDay?: number; week?: number; harvests?: number; earned?: number; spent?: number }) =>
    count.run({ day: dayOf(nowMs), players: 0, newcomers: 0, nextDay: 0, week: 0, harvests: 0, earned: 0, spent: 0, ...values });

  const visit = (playerId: number, nowMs = Date.now()) => {
    const today = dayOf(nowMs);
    const row = select.get(playerId);
    if (!row) {
      addVisit.run(playerId, today, today);
      add(nowMs, { players: 1, newcomers: 1 });
    } else if (String(row.last_day) < today) {
      setLastDay.run(today, playerId);
      add(nowMs, {
        players: 1,
        nextDay: Number(row.first_day === dayOf(nowMs - DAY_MS)),
        week: Number(row.first_day === dayOf(nowMs - 7 * DAY_MS)),
      });
    }
  };

  return {
    /** Игрок открыл игру или что-то в ней сделал */
    visit,

    /** Учитывает новые урожаи из записи прогресса */
    addHarvests(playerId: number, totalHarvests: number, nowMs = Date.now()) {
      visit(playerId, nowMs);
      const fresh = Math.floor(totalHarvests) - Number(select.get(playerId)!.harvests);
      if (fresh <= 0) return;
      setHarvests.run(Math.floor(totalHarvests), playerId);
      add(nowMs, { harvests: fresh });
    },

    /** Учитывает, на сколько изменились монеты с прошлой записи. Сделки между игроками сюда не входят */
    addCoins(change: number, nowMs = Date.now()) {
      if (change) add(nowMs, change > 0 ? { earned: change } : { spent: -change });
    },

    /** Те же общие числа для страницы в игре */
    report(nowMs = Date.now(), cheaters = 0): StatsReport {
      const ago = (days: number) => dayOf(nowMs - days * DAY_MS);
      const get = (from: number, to: number) => sum.get(ago(from), ago(to)) as Record<'newcomers' | 'nextDay' | 'week', number>;
      const everyone = playerLevels.all(ago(GONE_DAYS - 1)) as { level: number; gone: number }[];
      const purses = coins.all().map((row) => Number(row.coins));
      return {
        total: Number(total.get()!.n),
        week: Number(activeSince.get(ago(6))!.n),
        month: Number(activeSince.get(ago(29))!.n),
        cheaters,
        days: Array.from({ length: DAYS_SHOWN }, (_, i) => {
          const day = ago(DAYS_SHOWN - 1 - i);
          const row = selectDay.get(day);
          return {
            day, players: Number(row?.players ?? 0), newcomers: Number(row?.newcomers ?? 0), harvests: Number(row?.harvests ?? 0),
            earned: Math.round(Number(row?.earned ?? 0)), spent: Math.round(Number(row?.spent ?? 0)),
          };
        }),
        nextDay: { back: get(29, 0).nextDay, of: get(30, 1).newcomers },
        inWeek: { back: get(29, 0).week, of: get(36, 7).newcomers },
        levels: LEVEL_GROUPS.map(([from, to]) => {
          const group = everyone.filter(({ level }) => level >= from && (to === null || level <= to));
          return { from, to, players: group.length, gone: group.filter(({ gone }) => gone).length };
        }),
        medianCoins: Math.round(purses[Math.floor(purses.length / 2)] ?? 0),
        strains: strains.all().map((row) => ({ id: String(row.strain), count: Number(row.n) })),
        items: items.all().filter((row) => Object.hasOwn(GOODS, String(row.item_id))).slice(0, 10).map((row) => ({ id: String(row.item_id), players: Number(row.players) })),
      };
    },

    /** Отчёт для владельца */
    describe(nowMs = Date.now(), cheaters = 0): string {
      const ago = (days: number) => dayOf(nowMs - days * DAY_MS);
      const get = (from: number, to: number) => sum.get(ago(from), ago(to)) as Record<'players' | 'newcomers' | 'nextDay' | 'week' | 'harvests', number>;
      const day = (title: string, days: number) => {
        const s = get(days, days);
        return `${title}: игроков ${s.players}, новых ${s.newcomers}, урожаев ${s.harvests}`;
      };
      const level = levels.get() as Record<'n' | 'five' | 'ten' | 'top', number>;
      const top = strains.all().map((row, i) => `${i + 1}. ${row.strain}: ${row.n}`);
      return [
        '📊 Статистика игры',
        '',
        `Всего игроков: ${total.get()!.n}`,
        `Заходили за 7 дней: ${activeSince.get(ago(6))!.n}`,
        `Заходили за 30 дней: ${activeSince.get(ago(29))!.n}`,
        '',
        day('Сегодня', 0),
        day('Вчера', 1),
        '',
        // Сегодняшние новички ещё не могли вернуться, поэтому сравниваем со вчерашними
        `Вернулись на следующий день: ${share(get(29, 0).nextDay, get(30, 1).newcomers)}`,
        `Вернулись через неделю: ${share(get(29, 0).week, get(36, 7).newcomers)}`,
        '',
        `Уровень 5 и выше: ${share(level.five, level.n)}`,
        `Уровень 10 и выше: ${share(level.ten, level.n)}`,
        `Уровень 18 и выше: ${share(level.top, level.n)}`,
        ...(top.length ? ['', 'Сейчас растёт чаще всего:', ...top] : []),
        ...(cheaters ? ['', `Замечены в накрутке: ${cheaters}`] : []),
        '',
        'Сутки начинаются в полночь по Гринвичу.',
      ].join('\n');
    },
  };
};

export type Stats = ReturnType<typeof createStats>;
