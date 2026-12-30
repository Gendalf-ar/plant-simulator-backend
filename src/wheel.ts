import { randomInt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createTraces } from './traces.ts';
import { inTransaction } from './database.ts';
import { getLevel } from './fairness.ts';
import { GOODS } from './goods.ts';
import type { DealItem, Journal } from './journal.ts';
import type { Rarity } from './rarity.ts';
import type { SaveData } from './saves.ts';

const DAY_MS = 86_400_000;
/** Новый день у колеса начинается в полночь по Москве, часы телефона ни на что не влияют */
const OFFSET_MS = 3 * 3_600_000;
const dayOf = (nowMs: number) => Math.floor((nowMs + OFFSET_MS) / DAY_MS);

type Reward = { coins: number } | { tokens: number } | { supplies: true } | { main: true };
/** Секторы по порядку на колесе. chance – в процентах, монеты – для первого уровня */
export const SECTORS: { id: string; chance: number; reward: Reward }[] = [
  { id: 'main', chance: 2, reward: { main: true } },
  { id: 'coins-s', chance: 30, reward: { coins: 100 } },
  { id: 'token', chance: 15, reward: { tokens: 1 } },
  { id: 'coins-l', chance: 12, reward: { coins: 400 } },
  { id: 'supplies', chance: 12, reward: { supplies: true } },
  { id: 'coins-xl', chance: 3, reward: { coins: 1500 } },
  { id: 'coins-m', chance: 22, reward: { coins: 200 } },
  { id: 'tokens', chance: 4, reward: { tokens: 3 } },
];
/** На этом вращении главный приз выпадает точно, если раньше не выпал */
export const GUARANTEE = 30;
/** Дороже этого вещи в главный приз не попадают: на них копят сами */
export const MAX_PRIZE_PRICE = 260_000;
/** Из скольких вещей выбирают главный приз */
const CHOICES = 3;
/** Мешок монет, если подходящих вещей меньше трёх. Для первого уровня */
const BAG_COINS = 2000;
export const BAG = 'coins';

/** Те же монеты за день, что у календаря: getDailyScale в src/utils/levels.ts игры */
const getScale = (level: number) => 1 + 0.25 * (level - 1);

/** Припасы: подходят тем, у кого уровень от level до until */
export const SUPPLIES: (DealItem & { level: number; until?: number })[] = [
  { id: 'treatment-fungicide', type: 'treatment', count: 2, level: 1, until: 9 },
  { id: 'treatment-insecticide', type: 'treatment', count: 2, level: 1, until: 9 },
  { id: 'fertilizer-bloom-basic', type: 'fertilizer', count: 3000, level: 1, until: 4 },
  { id: 'weed-blue-dream', type: 'seed', count: 2, level: 2, until: 7 },
  { id: 'treatment-ladybugs', type: 'treatment', count: 1, level: 2, until: 14 },
  { id: 'treatment-bacillus', type: 'treatment', count: 1, level: 3 },
  { id: 'booster-organic', type: 'booster', count: 4, level: 3, until: 12 },
  { id: 'treatment-phytoseiulus', type: 'treatment', count: 1, level: 4 },
  { id: 'fertilizer-bloom-mid', type: 'fertilizer', count: 3000, level: 5, until: 11 },
  { id: 'booster-root', type: 'booster', count: 3, level: 5 },
  { id: 'booster-bloom', type: 'booster', count: 3, level: 7 },
  { id: 'booster-resin', type: 'booster', count: 3, level: 8 },
  { id: 'weed-og-kush', type: 'seed', count: 3, level: 10, until: 14 },
  { id: 'fertilizer-bloom-adv', type: 'fertilizer', count: 5000, level: 12 },
  { id: 'weed-wedding-cake', type: 'seed', count: 3, level: 15 },
];

/** Вещи одной линейки заменяют друг друга: у кого есть большая, тому маленькая не нужна */
const SINGLE = ['light', 'press', 'climate', 'cooler', 'heater', 'co2', 'filter', 'freezer', 'humidifier', 'timer'];
const getLine = (id: string) => (SINGLE.includes(GOODS[id].type) ? GOODS[id].type : id.split('-').slice(0, 2).join('-'));
/** Горшки и земля нужны десятками, один такой предмет подарком не станет */
const NOT_PRIZES = ['pot', 'substrate'];

const shuffle = <T>(list: T[]): T[] => {
  const left = [...list];
  return list.map(() => left.splice(randomInt(left.length), 1)[0]);
};

/** Дорогие вещи своего уровня, которых у игрока ещё нет. По одной из линейки, сначала самые дорогие */
export const listPrizes = (level: number, isOwned: (id: string) => boolean): string[] => {
  const suitable = Object.keys(GOODS)
    .filter((id) => !NOT_PRIZES.includes(GOODS[id].type) && GOODS[id].level <= level && GOODS[id].price <= MAX_PRIZE_PRICE)
    .sort((a, b) => GOODS[b].price - GOODS[a].price);
  const best = new Map<string, number>();
  for (const id of Object.keys(GOODS).filter(isOwned)) best.set(getLine(id), Math.max(best.get(getLine(id)) ?? 0, GOODS[id].price));
  const lines = new Set<string>();
  return suitable.filter((id) => {
    const line = getLine(id);
    if (lines.has(line) || GOODS[id].price <= (best.get(line) ?? 0)) return false;
    lines.add(line);
    return true;
  });
};

/** Три вещи на выбор: случайные из самых дорогих, пресс среди них всегда, если он не слишком дёшев для уровня */
const pickOptions = (prizes: string[]): string[] => {
  const top = shuffle(prizes.slice(0, 5));
  const press = prizes.find((id) => GOODS[id].type === 'press' && GOODS[id].price * 10 >= GOODS[prizes[0]].price);
  const options = [...new Set([...(press ? [press] : []), ...top])].slice(0, CHOICES);
  return options.length < CHOICES ? [...options, BAG] : options;
};

interface Prize {
  coins?: number;
  tokens?: number;
  item?: DealItem;
  /** Главный приз: из чего выбирать, сколько монет в мешке и что выбрано */
  options?: string[];
  bag?: number;
  chosen?: string;
}

export interface Spinner {
  id: number;
  /** null – сад ещё не сохранён на сервере */
  data: SaveData | null;
  isFair: boolean;
  isTrial: boolean;
}
export type WheelResult = 'ok' | 'closed' | 'wait' | 'choose' | 'bad_request';

/**
 * Колесо удачи: одно вращение в день. Что выпало, решает сервер и сразу записывает в журнал,
 * поэтому повтор запроса, старая копия сада и перевод часов второго приза не дают
 */
export const createWheel = (db: DatabaseSync, journal: Journal, rarity: Rarity, random: (max: number) => number = randomInt, traces = createTraces(db)) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS wheel (
      player_id INTEGER NOT NULL,
      day INTEGER NOT NULL,
      sector TEXT NOT NULL,
      prize TEXT NOT NULL,
      PRIMARY KEY (player_id, day)
    ) STRICT;
  `);
  const add = db.prepare('INSERT INTO wheel VALUES (?, ?, ?, ?)');
  const setPrize = db.prepare('UPDATE wheel SET prize = ? WHERE player_id = ? AND day = ?');
  const selectLast = db.prepare('SELECT day, sector, prize FROM wheel WHERE player_id = ? ORDER BY day DESC LIMIT 1');
  const countSince = db.prepare(`SELECT count(*) AS n FROM wheel WHERE player_id = ?1
    AND day > coalesce((SELECT max(day) FROM wheel WHERE player_id = ?1 AND sector = 'main'), -1)`);

  const getLast = (playerId: number) => {
    const row = selectLast.get(playerId);
    return row ? { day: Number(row.day), sector: String(row.sector), prize: JSON.parse(String(row.prize)) as Prize } : null;
  };
  /** День последнего вращения, даже если потом игрок удалил свои данные */
  const getLastDay = (playerId: number, last: ReturnType<typeof getLast>, nowMs: number) => Math.max(last?.day ?? 0, traces.get(playerId, nowMs)?.wheelDay ?? 0);
  const isWaiting = (last: ReturnType<typeof getLast>) => last?.sector === 'main' && !last.prize.chosen;
  const getMisses = (playerId: number) => Number(countSince.get(playerId)!.n);
  const levelOf = ({ data }: Spinner) => (data ? getLevel(data.game.version, data.game.state.profile.experience) : 1);
  const isClosed = ({ data, isFair, isTrial }: Spinner) => !data || !isFair || isTrial;

  const rollSector = (misses: number) => {
    if (misses + 1 >= GUARANTEE) return SECTORS.find(({ id }) => id === 'main')!;
    let left = random(100);
    return SECTORS.find(({ chance }) => (left -= chance) < 0)!;
  };

  const makePrize = (spinner: Spinner, reward: Reward): Prize => {
    const level = levelOf(spinner);
    if ('coins' in reward) return { coins: Math.round(reward.coins * getScale(level)) };
    if ('tokens' in reward) return { tokens: reward.tokens };
    if ('supplies' in reward) {
      const suitable = SUPPLIES.filter((item) => item.level <= level && level <= (item.until ?? Infinity));
      const { id, type, count } = suitable[random(suitable.length)];
      return { item: { id, type, count } };
    }
    const prizes = listPrizes(level, (id) => journal.countOwned(spinner.id, spinner.data!, id) > 0);
    return { options: pickOptions(prizes), bag: Math.round(BAG_COINS * getScale(level)) };
  };

  return {
    describe(spinner: Spinner, nowMs = Date.now()) {
      const today = dayOf(nowMs);
      const last = getLast(spinner.id);
      const lastDay = getLastDay(spinner.id, last, nowMs);
      const scale = getScale(levelOf(spinner));
      return {
        isOpen: !isClosed(spinner),
        canSpin: !isClosed(spinner) && !isWaiting(last) && lastDay < today,
        /** Когда можно будет крутить снова */
        nextAt: (Math.max(today, lastDay) + 1) * DAY_MS - OFFSET_MS,
        misses: getMisses(spinner.id),
        guarantee: GUARANTEE,
        sectors: SECTORS.map(({ id, chance, reward }) => ({ id, chance, ...('coins' in reward ? { coins: Math.round(reward.coins * scale) } : reward) })),
        last: last && { isToday: last.day >= today, sector: last.sector, ...last.prize },
      };
    },

    spin(spinner: Spinner, nowMs = Date.now()): WheelResult {
      if (isClosed(spinner)) return 'closed';
      const today = dayOf(nowMs);
      const last = getLast(spinner.id);
      if (isWaiting(last)) return 'choose';
      if (getLastDay(spinner.id, last, nowMs) >= today) return 'wait';
      const sector = rollSector(getMisses(spinner.id));
      const prize = makePrize(spinner, sector.reward);
      const reason = `wheel:${today}` as const;
      inTransaction(db, () => {
        add.run(spinner.id, today, sector.id, JSON.stringify(prize));
        if (prize.tokens) rarity.addPrize(spinner.id, reason, prize.tokens, nowMs);
        else if (!prize.options) journal.grant(spinner.id, reason, prize.coins ?? 0, prize.item ? [prize.item] : []);
      });
      return 'ok';
    },

    /** Игрок выбрал одну из трёх вещей главного приза */
    choose(spinner: Spinner, choice: unknown): WheelResult {
      if (isClosed(spinner)) return 'closed';
      const last = getLast(spinner.id);
      if (last?.sector !== 'main' || typeof choice !== 'string' || !last.prize.options!.includes(choice)) return 'bad_request';
      // Ответ на первый запрос мог потеряться
      if (last.prize.chosen) return last.prize.chosen === choice ? 'ok' : 'bad_request';
      inTransaction(db, () => {
        setPrize.run(JSON.stringify({ ...last.prize, chosen: choice }), spinner.id, last.day);
        const isBag = choice === BAG;
        journal.grant(spinner.id, `wheel:${last.day}`, isBag ? last.prize.bag! : 0, isBag ? [] : [{ id: choice, type: GOODS[choice].type, count: 1 }]);
      });
      return 'ok';
    },
  };
};

export type Wheel = ReturnType<typeof createWheel>;
