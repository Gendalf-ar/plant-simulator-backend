import type { DatabaseSync } from 'node:sqlite';
import type { SaveData, Saves } from './saves.ts';

/** Отметка в сохранении: оно сделано в режиме разработчика */
const isDevSave = (data: SaveData) => (data.game.state as { devMode?: unknown }).devMode === true;

/**
 * Режим разработчика для владельца игры: бесконечные монеты и любой уровень.
 * Обычный сад на это время откладывается и возвращается при выключении
 */
export const createDevMode = (db: DatabaseSync, saves: Saves) => {
  db.exec('CREATE TABLE IF NOT EXISTS dev_saves (player_id INTEGER PRIMARY KEY, data TEXT NOT NULL) STRICT');
  const keep = db.prepare('INSERT OR REPLACE INTO dev_saves VALUES (?, ?)');
  const select = db.prepare('SELECT data FROM dev_saves WHERE player_id = ?');
  const remove = db.prepare('DELETE FROM dev_saves WHERE player_id = ?');

  return {
    /** Откладывает обычный сад. false – откладывать ещё нечего */
    start(playerId: number): boolean {
      const save = saves.get(playerId);
      if (!save) return false;
      // Повторное включение не должно отложить пробный сад вместо обычного
      if (!isDevSave(save.data)) keep.run(playerId, JSON.stringify(save.data));
      return select.get(playerId) !== undefined;
    },

    /** Возвращает обычный сад */
    stop(playerId: number): boolean {
      const row = select.get(playerId);
      const save = saves.get(playerId);
      if (!row || !save) return false;
      // Чужое имя устройства: иначе игра приняла бы запись за свою и отправила поверх пробный сад
      saves.put(playerId, save.revision, 'dev-mode', JSON.parse(String(row.data)));
      remove.run(playerId);
      return true;
    },

    /** Эту запись не нужно проверять и учитывать в статистике */
    covers: (playerId: number, data: SaveData): boolean => isDevSave(data) && select.get(playerId) !== undefined,
  };
};

export type DevMode = ReturnType<typeof createDevMode>;
