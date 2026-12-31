import type { DatabaseSync } from 'node:sqlite';
import { getGardenPaid, getGardenShare } from './gardens.ts';
import type { Profile, SaveData } from './saves.ts';

const HOUR_MS = 3600 * 1000;
/** Последняя версия сохранений, где опыт за уровни считался по-старому */
const EVEN_EXP_VERSION = 4;

/** Та же формула, что в игре, в src/utils/levels.ts */
const getLevelStart = (level: number) => Math.round(50 * level * (level - 1) * (1 + ((level - 1) / 6) ** 2));
const getEvenLevelStart = (level: number) => 50 * level * (level - 1);
const MAX_LEVEL = 500;
const findLevel = (experience: number, start: (level: number) => number) => {
  let level = 1;
  while (level < MAX_LEVEL && start(level + 1) <= experience) level += 1;
  return level;
};

/** Уровень по опыту. До четвёртой версии каждый уровень стоил 100 опыта */
export const getLevel = (version: number, experience: number): number => {
  if (version < EVEN_EXP_VERSION) return Math.floor(experience / 100) + 1;
  return findLevel(experience, version === EVEN_EXP_VERSION ? getEvenLevelStart : getLevelStart);
};

/** Опыт старой версии по новой шкале: уровень и заполненная часть полоски те же */
const convertExperience = (version: number, experience: number) => {
  if (version < EVEN_EXP_VERSION) return getLevelStart(getLevel(version, experience)) + (experience % 100) * getLevel(version, experience);
  const level = findLevel(experience, getEvenLevelStart);
  const share = (experience - getEvenLevelStart(level)) / (100 * level);
  return getLevelStart(level) + share * (getLevelStart(level + 1) - getLevelStart(level));
};

/** С этого уровня доступно почти всё оборудование, и доход больше не растёт */
const TOP_LEVEL = 22;
/**
 * Больше за час не получить, даже если играть без перерыва с лучшим оборудованием уровня.
 * При изменении наград и скорости роста в игре проверьте и эти пределы
 */
const getHourly = (level: number, share = 1) => {
  const square = Math.min(level, TOP_LEVEL) ** 2;
  return { harvests: (40 + 1.5 * square) * share, coins: (2000 + 1300 * square) * share, exp: (500 + 38 * square) * share };
};
/** Запас на подарки, достижения и первые минуты игры */
const SPARE = { harvests: 60, coins: 60_000, exp: 8000 };
/** За сколько часов копится запас, если не играть. Нужен для урожая, который долго лежал в мастерской */
export const MAX_SAVED_HOURS = 72;
export const SPARE_COINS = SPARE.coins;
/** share – во сколько раз больше приносят два сада */
export const getHourlyCoins = (level: number, share = 1): number => getHourly(level, share).coins;
/** После стольких отказов игрок считается нарушителем */
const MAX_REFUSALS = 3;

export type Verdict =
  | 'fair'
  /** Записать можно, но подарков за этого игрока другим не будет */
  | 'suspicious'
  /** Столько не заработать: запись не принимать */
  | 'refused';

/**
 * Следит, чтобы прогресс не рос быстрее, чем позволяет игра. У игрока есть запас урожаев, монет и опыта:
 * он пополняется со временем, а каждая запись тратит его на прирост
 */
export const createFairness = (db: DatabaseSync) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fairness (
      player_id INTEGER PRIMARY KEY,
      -- Первая запись игрока на сервере
      since INTEGER NOT NULL,
      harvests INTEGER NOT NULL,
      suspicion TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS allowance (
      player_id INTEGER PRIMARY KEY,
      checked_at INTEGER NOT NULL,
      harvests REAL NOT NULL,
      coins REAL NOT NULL,
      exp REAL NOT NULL,
      refusals INTEGER NOT NULL
    ) STRICT;
  `);
  const start = db.prepare('INSERT INTO fairness VALUES (?, ?, ?, NULL) ON CONFLICT DO NOTHING');
  const select = db.prepare('SELECT since, suspicion FROM fairness WHERE player_id = ?');
  const mark = db.prepare('UPDATE fairness SET suspicion = ? WHERE player_id = ? AND suspicion IS NULL');
  const count = db.prepare('SELECT count(*) AS n FROM fairness WHERE suspicion IS NOT NULL');
  const selectAllowance = db.prepare('SELECT * FROM allowance WHERE player_id = ?');
  const setAllowance = db.prepare('INSERT OR REPLACE INTO allowance VALUES (?, ?, ?, ?, ?, ?)');
  const refuse = db.prepare('UPDATE allowance SET refusals = refusals + 1 WHERE player_id = ? RETURNING refusals');

  const isFair = (playerId: number): boolean => (select.get(playerId)?.suspicion ?? null) === null;

  return {
    isFair,
    /** Когда игрок впервые сохранился на сервере */
    getSince: (playerId: number, nowMs = Date.now()): number => Number(select.get(playerId)?.since ?? nowMs),
    /** Сколько игроков замечено в накрутке */
    countCheaters: (): number => Number(count.get()!.n),

    /** Сравнивает новую запись с прошлой. previous = null, если игрок пишет впервые */
    check(playerId: number, data: SaveData, previous: SaveData | null, nowMs = Date.now(), dealCoins = 0): Verdict {
      const { profile } = data.game.state;
      const { version } = data.game;
      start.run(playerId, nowMs, Math.floor(profile.totalHarvests));
      const before: Pick<Profile, 'coins' | 'experience' | 'totalHarvests'> = previous?.game.state.profile ?? { coins: 0, experience: 0, totalHarvests: 0 };
      const oldVersion = previous?.game.version ?? version;
      const oldExperience = oldVersion <= EVEN_EXP_VERSION && version > EVEN_EXP_VERSION ? convertExperience(oldVersion, before.experience) : before.experience;
      const gained = {
        harvests: Math.max(0, profile.totalHarvests - before.totalHarvests),
        // Монеты по сделкам считает журнал, здесь только заработок. Второй сад купить можно, а получить даром нельзя
        coins: profile.coins - before.coins - dealCoins + Math.max(0, getGardenPaid(data) - getGardenPaid(previous)),
        exp: Math.max(0, profile.experience - oldExperience),
      };

      const row = selectAllowance.get(playerId);
      if (!row) setAllowance.run(playerId, nowMs, SPARE.harvests, SPARE.coins, SPARE.exp, 0);
      // Кто играл до появления проверки, тому время считаем с первой записи
      const checkedAt = Number(row?.checked_at ?? select.get(playerId)!.since);
      const hours = Math.max(0, nowMs - checkedAt) / HOUR_MS;
      // Уровень берём прошлый: иначе накрученный опыт сам поднял бы себе предел
      const level = getLevel(version, oldExperience) + 1;
      const hourly = getHourly(level, getGardenShare(data, level));
      const left = (key: 'harvests' | 'coins' | 'exp') =>
        Math.min(Math.max(Number(row?.[key] ?? 0), SPARE[key] + hourly[key] * MAX_SAVED_HOURS), Number(row?.[key] ?? SPARE[key]) + hourly[key] * hours)
        // Половину потраченного можно вернуть, если продать покупки
        - (key === 'coins' && gained.coins < 0 ? gained.coins / 2 : gained[key]);
      const rest = { harvests: left('harvests'), coins: left('coins'), exp: left('exp') };

      const broken = (['harvests', 'exp', 'coins'] as const).find((key) => rest[key] < 0);
      if (!broken) {
        setAllowance.run(playerId, nowMs, rest.harvests, rest.coins, rest.exp, Number(row?.refusals ?? 0));
        return isFair(playerId) ? 'fair' : 'suspicious';
      }
      console.warn('Невозможный прогресс в сохранении:', broken);
      // Возвращать новичка не к чему, поэтому сад остаётся у него, но с отметкой
      if (!previous) {
        mark.run(broken, playerId);
        return 'suspicious';
      }
      if (Number(refuse.get(playerId)!.refusals) >= MAX_REFUSALS) mark.run(broken, playerId);
      return 'refused';
    },
  };
};

export type Fairness = ReturnType<typeof createFairness>;
