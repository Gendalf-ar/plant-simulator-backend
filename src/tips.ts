import type { DatabaseSync } from 'node:sqlite';

const HOUR_MS = 3600 * 1000;
/** Сколько подсказок игрок может оставить друзьям за день. Чуть меньше суток, чтобы время не сползало */
export const TIPS_PER_DAY = 5;
const DAY_MS = 20 * HOUR_MS;
/** Старая подсказка уже ни к чему: растение изменилось */
const KEEP_MS = 72 * HOUR_MS;

/** Беды, которые умеет называть игра. Других в подсказке быть не может, поэтому и написать другу что попало нельзя */
export const TROUBLES = [
  'flood', 'dry', 'hungry', 'salty', 'ph', 'hot', 'cold', 'damp', 'arid', 'dark', 'longday',
  'phytophthora', 'mildew', 'aphids', 'mites', 'whitefly',
];

/** Подсказка в том виде, в каком её получает хозяин сада */
export interface Tip {
  /** Время подсказки в миллисекундах. Растёт с каждой записью */
  id: number;
  plantId: string;
  trouble: string;
  friendName: string;
}

export type TipResult = 'sent' | 'already' | 'limit' | 'gone';

/** Друг осмотрел растение и назвал причину. Решать, что с этим делать, будет хозяин */
export const createTips = (db: DatabaseSync) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tips (
      -- Время подсказки, миллисекунды
      id INTEGER PRIMARY KEY,
      guest_id INTEGER NOT NULL,
      host_id INTEGER NOT NULL,
      plant_id TEXT NOT NULL,
      trouble TEXT NOT NULL,
      UNIQUE (host_id, plant_id, trouble)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS tips_by_guest ON tips (guest_id);
  `);
  const forget = db.prepare('DELETE FROM tips WHERE id < ?');
  const lastId = db.prepare('SELECT max(id) AS id FROM tips');
  const insert = db.prepare('INSERT INTO tips VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
  const countGuest = db.prepare('SELECT count(*) AS n FROM tips WHERE guest_id = ? AND id > ?');
  const listHost = db.prepare(`
    SELECT t.id, t.plant_id, t.trouble, coalesce(p.name, 'Игрок') AS name
    FROM tips t LEFT JOIN players p ON p.player_id = t.guest_id WHERE t.host_id = ? AND t.id > ? ORDER BY t.id
  `);

  const list = (hostId: number, nowMs = Date.now()): Tip[] =>
    listHost.all(hostId, nowMs - KEEP_MS).map((row) => ({
      id: Number(row.id), plantId: String(row.plant_id), trouble: String(row.trouble), friendName: String(row.name),
    }));

  return {
    list,

    /** О каких бедах этого растения хозяину уже сказали */
    getAdvised: (tips: Tip[], plantId: unknown): string[] => tips.filter((t) => t.plantId === plantId).map((t) => t.trouble),

    getLeft: (guestId: number, nowMs = Date.now()): number =>
      Math.max(0, TIPS_PER_DAY - Number(countGuest.get(guestId, nowMs - DAY_MS)!.n)),

    /** plant – растение из сохранения хозяина и беды, которые у него сейчас видны. undefined – его уже нет */
    send(guestId: number, hostId: number, plant: { plantId: string; troubles: string[] } | undefined, trouble: unknown, nowMs = Date.now()): TipResult {
      if (!plant || typeof trouble !== 'string' || !plant.troubles.includes(trouble)) return 'gone';
      forget.run(nowMs - KEEP_MS);
      if (this.getAdvised(list(hostId, nowMs), plant.plantId).includes(trouble)) return 'already';
      if (this.getLeft(guestId, nowMs) === 0) return 'limit';
      const id = Math.max(nowMs, Number(lastId.get()!.id ?? 0) + 1);
      return insert.run(id, guestId, hostId, plant.plantId, trouble).changes > 0 ? 'sent' : 'already';
    },
  };
};
