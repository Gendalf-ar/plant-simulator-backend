import type { DatabaseSync } from 'node:sqlite';

export interface Reminder {
  at: number;
  /** Сколько растений созреет */
  count: number;
  /** Вместо урожая – предупреждение о непогоде */
  storm?: StormKind;
}

export const STORMS = ['frost', 'heat', 'rain', 'wind'] as const;
export type StormKind = (typeof STORMS)[number];

/** Пять сообщений об урожае и одно о непогоде */
const MAX_REMINDERS = 5;

export const isReminders = (value: unknown): value is Reminder[] =>
  Array.isArray(value) &&
  value.filter((r) => !r?.storm).length <= MAX_REMINDERS &&
  value.filter((r) => r?.storm).length <= 1 &&
  value.every((r) => Number.isSafeInteger(r?.at) && r.at > 0 && Number.isSafeInteger(r.count) && r.count > 0 && r.count < 1000 && (r.storm === undefined || STORMS.includes(r.storm)));

/** Сервер мог стоять: позже этого предупреждать о непогоде поздно */
const STORM_LATE_MS = 20 * 60_000;

export const createReminders = (db: DatabaseSync) => {
  db.exec(`
    -- Игроки, которые нажали «Старт» у бота: остальным Telegram писать не разрешает
    CREATE TABLE IF NOT EXISTS subscribers (
      player_id INTEGER PRIMARY KEY,
      enabled INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS reminders (
      player_id INTEGER NOT NULL,
      at INTEGER NOT NULL,
      count INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS storm_reminders (
      player_id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS reminders_by_time ON reminders (at);
    CREATE INDEX IF NOT EXISTS reminders_by_player ON reminders (player_id);
  `);
  const clear = db.prepare('DELETE FROM reminders WHERE player_id = ?');
  const add = db.prepare('INSERT INTO reminders VALUES (?, ?, ?)');
  const clearStorm = db.prepare('DELETE FROM storm_reminders WHERE player_id = ?');
  const addStorm = db.prepare('INSERT INTO storm_reminders VALUES (?, ?, ?)');
  const takeStorms = db.prepare('DELETE FROM storm_reminders WHERE at <= ? RETURNING player_id, at, kind');
  const takeDue = db.prepare('DELETE FROM reminders WHERE at <= ? RETURNING player_id, count');
  const subscribe = db.prepare('INSERT INTO subscribers VALUES (?, ?) ON CONFLICT DO UPDATE SET enabled = excluded.enabled');
  const subscribeNew = db.prepare('INSERT INTO subscribers (player_id, enabled) VALUES (?, 1) ON CONFLICT DO NOTHING');
  const isEnabled = db.prepare('SELECT 1 FROM subscribers WHERE player_id = ? AND enabled = 1');

  return {
    /** Заменяет план напоминаний: у новой записи прогресса он свой */
    plan(playerId: number, list: Reminder[]) {
      clear.run(playerId);
      clearStorm.run(playerId);
      for (const { at, count, storm } of list) {
        if (storm) addStorm.run(playerId, at, storm);
        else add.run(playerId, at, count);
      }
    },

    /** Забирает предупреждения о непогоде. Опоздавшие не отправляем: непогода уже началась */
    takeStorms(nowMs = Date.now()): { playerId: number; kind: StormKind }[] {
      return takeStorms.all(nowMs)
        .filter((row) => nowMs - Number(row.at) < STORM_LATE_MS && isEnabled.get(row.player_id))
        .map((row) => ({ playerId: Number(row.player_id), kind: row.kind as StormKind }));
    },

    /** Забирает наступившие напоминания, по одному на игрока. Второй раз они уже не придут */
    takeDue(nowMs = Date.now()): { playerId: number; count: number }[] {
      const counts = new Map<number, number>();
      for (const row of takeDue.all(nowMs)) {
        const playerId = Number(row.player_id);
        counts.set(playerId, (counts.get(playerId) ?? 0) + Number(row.count));
      }
      return [...counts].filter(([id]) => isEnabled.get(id)).map(([playerId, count]) => ({ playerId, count }));
    },

    /** Возвращает напоминание, которое не удалось отправить */
    retry: (playerId: number, at: number, count: number) => void add.run(playerId, at, count),

    /** Включает напоминания новому игроку и возвращает true. Кто уже выбрал сам, у того всё остаётся как было */
    greet: (playerId: number): boolean => subscribeNew.run(playerId).changes > 0,

    setEnabled: (playerId: number, enabled: boolean) => void subscribe.run(playerId, Number(enabled)),
  };
};

export type Reminders = ReturnType<typeof createReminders>;
