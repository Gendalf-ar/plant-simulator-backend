import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export interface PlayerRow {
  /** Ключ для просмотра сада. Номер игрока в Telegram наружу не выходит */
  key: string;
  name: string;
  level: number;
  harvests: number;
  plants: number;
  /** Скольким растениям плохо */
  sick: number;
  /** Когда игра последний раз сохранилась, миллисекунды */
  savedAt: number;
}

const toCount = (value: unknown) => Math.max(0, Math.floor(Number(value)) || 0);
const getKey = (inviteCode: unknown) => createHash('sha256').update(`garden:${inviteCode}`).digest('hex').slice(0, 24);

/** Сады всех игроков для владельца игры. Только чтение: здесь ничего не записывается. Вызывается после createSaves и createFriends */
export const createPlayerGardens = (db: DatabaseSync) => {
  const selectAll = db.prepare(`
    SELECT p.name, p.invite_code, s.saved_at,
      json_extract(s.data, '$.game.state.profile.level') AS level,
      json_extract(s.data, '$.game.state.profile.totalHarvests') AS harvests,
      json_array_length(s.data, '$.plants.state.plants') + coalesce(json_array_length(s.data, '$.plants.state.parked'), 0) AS plants,
      (SELECT count(*) FROM (
        SELECT value FROM json_each(s.data, '$.plants.state.plants') UNION ALL SELECT value FROM json_each(s.data, '$.plants.state.parked')
      ) WHERE json_array_length(value, '$.troubles') > 0) AS sick
    FROM real_saves s JOIN players p USING (player_id)
    ORDER BY s.saved_at DESC
  `);
  const selectKeys = db.prepare('SELECT p.player_id, p.name, p.invite_code, s.saved_at FROM saves s JOIN players p USING (player_id)');

  return {
    list: (): PlayerRow[] =>
      selectAll.all().map((row) => ({
        key: getKey(row.invite_code),
        name: String(row.name),
        level: Math.max(1, toCount(row.level)),
        harvests: toCount(row.harvests),
        plants: toCount(row.plants),
        sick: toCount(row.sick),
        savedAt: Number(row.saved_at),
      })),

    find(key: string): { playerId: number; name: string; savedAt: number } | null {
      const row = selectKeys.all().find((r) => getKey(r.invite_code) === key);
      return row ? { playerId: Number(row.player_id), name: String(row.name), savedAt: Number(row.saved_at) } : null;
    },
  };
};

export type PlayerGardens = ReturnType<typeof createPlayerGardens>;
