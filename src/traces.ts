import { createHmac } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/** Дольше отметка не нужна: турнир идёт неделю */
const KEEP_MS = 8 * 24 * 3600 * 1000;

/**
 * Обезличенные отметки об удалённых игроках. Без них удаление данных возвращало бы попытки турнира, вращение колеса
 * и подарок новичка сколько угодно раз. Имени и номера здесь нет, а узнать игрока по отметке без ключа нельзя
 */
export const createTraces = (db: DatabaseSync, key = '') => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS traces (
      mark TEXT PRIMARY KEY,
      left_at INTEGER NOT NULL,
      -- Последняя неделя турнира и сколько попыток в ней потрачено
      week INTEGER,
      attempts INTEGER NOT NULL,
      wheel_day INTEGER
    ) STRICT;
  `);
  const select = db.prepare('SELECT week, attempts, wheel_day FROM traces WHERE mark = ? AND left_at > ?');
  const forget = db.prepare('DELETE FROM traces WHERE left_at <= ?');
  const add = db.prepare(`
    INSERT INTO traces VALUES (:mark, :now, :week, :attempts, :day)
    ON CONFLICT DO UPDATE SET left_at = :now, attempts = iif(:week IS NULL, attempts, :attempts),
      week = coalesce(:week, week), wheel_day = coalesce(:day, wheel_day)
  `);
  const markOf = (playerId: number) => createHmac('sha256', `trace:${key}`).update(String(playerId)).digest('base64url');

  return {
    /** null – за последние дни игрок своих данных не удалял */
    get(playerId: number, nowMs = Date.now()): { week: number | null; attempts: number; wheelDay: number | null } | null {
      const row = select.get(markOf(playerId), nowMs - KEEP_MS);
      return row ? { week: row.week === null ? null : Number(row.week), attempts: Number(row.attempts), wheelDay: row.wheel_day === null ? null : Number(row.wheel_day) } : null;
    },

    leave(playerId: number, used: { week: number | null; attempts: number; wheelDay: number | null }, nowMs = Date.now()) {
      forget.run(nowMs - KEEP_MS);
      add.run({ mark: markOf(playerId), now: nowMs, week: used.week, attempts: used.attempts, day: used.wheelDay });
    },
  };
};

export type Traces = ReturnType<typeof createTraces>;
