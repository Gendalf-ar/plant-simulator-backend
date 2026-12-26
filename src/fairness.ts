import type { DatabaseSync } from 'node:sqlite';
import type { SaveData } from './saves.ts';

const HOUR_MS = 3600 * 1000;
// Пределы с большим запасом. При изменении наград и скорости роста в игре проверьте и их
/** Самый быстрый сорт на всех местах самого большого бокса с лучшим оборудованием даёт около 540 урожаев в час */
const HARVESTS_PER_HOUR = 700;
const HARVESTS_AT_ONCE = 60;
/** Лучший урожай, отжатый в розин, приносит меньше, а запас покрывает награды и продажу всего оборудования */
const COINS_PER_HARVEST = 200_000;
const SPARE_COINS = 500_000;
const EXP_PER_HARVEST = 1000;
const SPARE_EXP = 60_000;
const EXP_PER_DAY = 1000;

/**
 * Замечает прогресс, который нельзя получить игрой. Сохранение при этом не отклоняется:
 * ошибка в расчётах не должна стоить игроку сада. Отмеченный игрок не приносит подарков другим
 */
export const createFairness = (db: DatabaseSync) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fairness (
      player_id INTEGER PRIMARY KEY,
      -- Первая запись игрока на сервере: от неё считается скорость
      since INTEGER NOT NULL,
      harvests INTEGER NOT NULL,
      suspicion TEXT
    ) STRICT;
  `);
  const start = db.prepare('INSERT INTO fairness VALUES (?, ?, ?, NULL) ON CONFLICT DO NOTHING');
  const select = db.prepare('SELECT since, harvests, suspicion FROM fairness WHERE player_id = ?');
  const mark = db.prepare('UPDATE fairness SET suspicion = ? WHERE player_id = ?');

  const findCheat = ({ coins, experience, totalHarvests }: SaveData['game']['state']['profile'], since: number, harvests: number, nowMs: number) => {
    const hours = Math.max(0, nowMs - since) / HOUR_MS;
    if (totalHarvests - harvests > HARVESTS_AT_ONCE + HARVESTS_PER_HOUR * hours) return 'harvests';
    if (coins > SPARE_COINS + COINS_PER_HARVEST * totalHarvests) return 'coins';
    if (experience > SPARE_EXP + EXP_PER_HARVEST * totalHarvests + (EXP_PER_DAY * hours) / 24) return 'experience';
    return null;
  };

  return {
    /** Не был ли игрок замечен в накрутке */
    isFair: (playerId: number): boolean => (select.get(playerId)?.suspicion ?? null) === null,

    /** Проверяет новую запись и говорит, честный ли это игрок */
    check(playerId: number, data: SaveData, nowMs = Date.now()): boolean {
      const { profile } = data.game.state;
      start.run(playerId, nowMs, Math.floor(profile.totalHarvests));
      const row = select.get(playerId)!;
      if (row.suspicion !== null) return false;
      const cheat = findCheat(profile, Number(row.since), Number(row.harvests), nowMs);
      if (!cheat) return true;
      mark.run(cheat, playerId);
      console.warn('Невозможный прогресс в сохранении:', cheat);
      return false;
    },
  };
};

export type Fairness = ReturnType<typeof createFairness>;
