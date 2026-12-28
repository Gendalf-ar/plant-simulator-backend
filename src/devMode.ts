import type { DatabaseSync } from 'node:sqlite';
import type { SaveData, Saves } from './saves.ts';

/** Отметка в сохранении: сад пробный, его завели в режиме разработчика или в бета-режиме */
const isTrialSave = (data: SaveData) => {
  const { devMode, betaMode } = data.game.state as { devMode?: unknown; betaMode?: unknown };
  return devMode === true || betaMode === true;
};

/**
 * Пробный сад: режим разработчика для владельца и бета-режим для тех, кто ввёл код.
 * Обычный сад на это время откладывается и возвращается при выключении
 */
export const createDevMode = (db: DatabaseSync, saves: Saves) => {
  const keep = db.prepare('INSERT OR REPLACE INTO dev_saves VALUES (?, ?)');
  const select = db.prepare('SELECT data FROM dev_saves WHERE player_id = ?');
  const remove = db.prepare('DELETE FROM dev_saves WHERE player_id = ?');
  const selectTester = db.prepare('SELECT 1 FROM beta_testers WHERE player_id = ?');

  const isOn = (playerId: number) => select.get(playerId) !== undefined;

  return {
    /** Игрок ввёл код бета-тестера */
    isTester: (playerId: number): boolean => selectTester.get(playerId) !== undefined,
    /** Обычный сад отложен, игрок сейчас в пробном */
    isOn,

    /** Откладывает обычный сад. false – откладывать ещё нечего */
    start(playerId: number): boolean {
      const save = saves.get(playerId);
      if (!save) return false;
      // Повторное включение не должно отложить пробный сад вместо обычного
      if (!isTrialSave(save.data)) keep.run(playerId, JSON.stringify(save.data));
      return isOn(playerId);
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

    /**
     * trial – запись пробного сада: её не проверяют и не учитывают.
     * alien – пробный сад пытаются выдать за обычный или прислали после выключения
     */
    classify(playerId: number, data: SaveData, previous: SaveData | null): 'trial' | 'alien' | 'normal' {
      if (isTrialSave(data)) return isOn(playerId) ? 'trial' : previous ? 'alien' : 'normal';
      return previous && isTrialSave(previous) ? 'alien' : 'normal';
    },

    /** Режим включили, но пробный сад до сервера так и не дошёл: игрок остался в обычном */
    forget: (playerId: number) => void remove.run(playerId),

    /** Настоящий прогресс игрока: пробный сад не должен влиять на награды других */
    getReal(playerId: number): SaveData | null {
      const row = select.get(playerId);
      return row ? JSON.parse(String(row.data)) : saves.get(playerId)?.data ?? null;
    },
  };
};

export type DevMode = ReturnType<typeof createDevMode>;
