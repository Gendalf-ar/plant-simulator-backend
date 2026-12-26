import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Содержимое одного хранилища игры в том виде, в каком его пишет zustand/persist */
interface StoredState {
  state: Record<string, unknown>;
  version: number;
}

/** Сервер не разбирает прогресс, только хранит его */
export interface SaveData {
  game: StoredState;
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

const isStoredState = (value: unknown): value is StoredState =>
  isObject(value) && isObject(value.state) && Number.isInteger(value.version);

export const isSaveData = (value: unknown): value is SaveData =>
  isObject(value) &&
  isStoredState(value.game) &&
  isObject(value.game.state.profile) &&
  isStoredState(value.plants) &&
  Array.isArray(value.plants.state.plants);

export const openSaves = (file: string) => {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS saves (
      player_id INTEGER PRIMARY KEY,
      revision INTEGER NOT NULL,
      device TEXT NOT NULL,
      saved_at INTEGER NOT NULL,
      data TEXT NOT NULL
    ) STRICT;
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

    close: () => db.close(),
  };
};

export type Saves = ReturnType<typeof openSaves>;
