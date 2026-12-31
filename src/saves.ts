import type { DatabaseSync } from 'node:sqlite';

/** Содержимое одного хранилища игры в том виде, в каком его пишет zustand/persist */
interface StoredState<T = Record<string, unknown>> {
  state: T;
  version: number;
}

export interface Profile {
  coins: number;
  experience: number;
  level: number;
  totalHarvests: number;
}

/** Из прогресса сервер читает только профиль, остальное хранит как есть */
export interface SaveData {
  game: StoredState<{ profile: Profile }>;
  plants: StoredState;
}

export interface Save {
  /** Растёт на единицу с каждой записью */
  revision: number;
  /** Устройство, с которого пришла запись */
  device: string;
  savedAt: number;
  data: SaveData;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** У настоящего сада вложенность около десяти. SQLite глубже тысячи не читает: такая запись ломала бы статистику, списки друзей и запуск сервера */
const MAX_DEPTH = 50;
const isShallow = (value: unknown, left = MAX_DEPTH): boolean =>
  typeof value !== 'object' || value === null || (left > 0 && Object.values(value).every((inner) => isShallow(inner, left - 1)));

/** Больше не бывает. Заодно числа остаются точными */
const MAX_NUMBER = 1e12;
/** Мест в самом большом боксе 20 и ещё 8 во втором саду, запас – на будущее */
const MAX_PLANTS = 200;

const isAmount = (value: unknown) => typeof value === 'number' && value >= 0 && value <= MAX_NUMBER;

const isProfile = (value: unknown): value is Profile =>
  isObject(value) && [value.coins, value.experience, value.level, value.totalHarvests].every(isAmount);

const isStoredState = (value: unknown): value is StoredState =>
  isObject(value) && isObject(value.state) && Number.isInteger(value.version);

const isListOfObjects = (value: unknown): value is Record<string, unknown>[] => Array.isArray(value) && value.every(isObject);

export const isSaveData = (value: unknown): value is SaveData =>
  isObject(value) &&
  isShallow(value) &&
  isStoredState(value.game) &&
  isProfile(value.game.state.profile) &&
  (value.game.state.inventory === undefined || isListOfObjects(value.game.state.inventory)) &&
  isStoredState(value.plants) &&
  isListOfObjects(value.plants.state.plants) &&
  (value.plants.state.parked === undefined || isListOfObjects(value.plants.state.parked)) &&
  value.plants.state.plants.length + (value.plants.state.parked?.length ?? 0) <= MAX_PLANTS;

export const createSaves = (db: DatabaseSync) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS saves (
      player_id INTEGER PRIMARY KEY,
      revision INTEGER NOT NULL,
      device TEXT NOT NULL,
      saved_at INTEGER NOT NULL,
      data TEXT NOT NULL
    ) STRICT;
    -- Обычные сады тех, кто сейчас играет в пробном: владелец и бета-тестеры
    CREATE TABLE IF NOT EXISTS dev_saves (player_id INTEGER PRIMARY KEY, data TEXT NOT NULL) STRICT;
    -- Кто ввёл код бета-тестера и какой
    CREATE TABLE IF NOT EXISTS beta_testers (player_id INTEGER PRIMARY KEY, code_id INTEGER NOT NULL) STRICT;
    -- Настоящий прогресс: статистика и список друзей не должны видеть пробные сады
    CREATE VIEW IF NOT EXISTS real_saves AS
      SELECT s.player_id, s.saved_at, coalesce(d.data, s.data) AS data FROM saves s LEFT JOIN dev_saves d USING (player_id);
  `);
  const select = db.prepare('SELECT revision, device, saved_at, data FROM saves WHERE player_id = ?');
  const insert = db.prepare('INSERT INTO saves VALUES (?, 1, ?, ?, ?) ON CONFLICT DO NOTHING');
  const update = db.prepare(
    'UPDATE saves SET revision = revision + 1, device = ?, saved_at = ?, data = ? WHERE player_id = ? AND revision = ?'
  );

  return {
    get(playerId: number): Save | null {
      const row = select.get(playerId);
      if (!row) return null;
      return {
        revision: Number(row.revision),
        device: String(row.device),
        savedAt: Number(row.saved_at),
        data: JSON.parse(String(row.data)),
      };
    },

    /** Пишет, только если игрок видел последнюю запись. Возвращает её новый номер или null */
    put(playerId: number, baseRevision: number, device: string, data: SaveData, nowMs = Date.now()): number | null {
      const json = JSON.stringify({ game: data.game, plants: data.plants });
      const { changes } =
        baseRevision === 0
          ? insert.run(playerId, device, nowMs, json)
          : update.run(device, nowMs, json, playerId, baseRevision);
      return changes ? baseRevision + 1 : null;
    },
  };
};

export type Saves = ReturnType<typeof createSaves>;
