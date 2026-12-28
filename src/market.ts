import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from './database.ts';
import { getHourlyCoins, getLevel, MAX_SAVED_HOURS, SPARE_COINS } from './fairness.ts';
import { GOODS } from './goods.ts';
import { getApplied } from './journal.ts';
import type { Journal } from './journal.ts';
import type { SaveData } from './saves.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Цена в процентах от магазинной. Узкий коридор не даёт передать богатство через «горшок за миллион» */
export const MIN_PERCENT = 60;
export const MAX_PERCENT = 90;
/** Эти монеты исчезают */
const FEE = 0.1;
const MAX_LOTS = 3;
const BUYS_PER_DAY = 5;
const LOT_MS = 3 * DAY_MS;
/** Купленное на барахолке нельзя сразу перепродать */
const RESALE_MS = 7 * DAY_MS;
/** Лот появляется не сразу, чтобы его нельзя было подгадать для конкретного покупателя */
const MIN_DELAY_MS = 10 * MINUTE_MS;
const MAX_DELAY_MS = 60 * MINUTE_MS;
const ACCESS = { level: 8, days: 7, harvests: 30 };
/** После стольких сделок за месяц двое перестают видеть лоты друг друга */
const PAIR_DEALS = 3;
const PAIR_MS = 30 * DAY_MS;
/** На столько закрывается торговля, если вещи появились ниоткуда */
const BLOCK_MS = 30 * DAY_MS;
/** Лоты самой игры, чтобы прилавок не пустовал. Уровни вещей: от и до */
const HOUSE_BANDS = [[1, 4], [5, 8], [8, 12], [12, 18]] as const;
/** Хозяин лотов игры */
const HOUSE = 0;
const NONCE = /^[\w-]{8,64}$/;

export type AccessProblem = 'level' | 'days' | 'harvests' | 'blocked' | 'dev' | 'no_save';
export type ListResult = 'ok' | 'closed' | 'bad_request' | 'limit' | 'no_item' | 'in_use' | 'recent';
export type BuyResult = 'ok' | 'closed' | 'gone' | 'limit' | 'level' | 'no_money';

/** Кто торгует и что о нём известно серверу */
export interface Trader {
  id: number;
  data: SaveData | null;
  /** Замечен в накрутке */
  isFair: boolean;
  /** Первая запись на сервере */
  since: number;
  isOwner: boolean;
  isTrial: boolean;
}

const getOwned = (data: SaveData): Map<string, number> => {
  const { inventory } = data.game.state as { inventory?: unknown };
  const owned = new Map<string, number>();
  for (const item of Array.isArray(inventory) ? inventory : []) {
    if (Object.hasOwn(GOODS, String(item?.id)) && Number.isFinite(item.quantity) && item.quantity > 0) {
      owned.set(item.id, (owned.get(item.id) ?? 0) + item.quantity);
    }
  }
  return owned;
};

/** Сколько таких вещей стоит в саду */
const countInUse = (data: SaveData, itemId: string): number => {
  const { selectedEquipment } = data.game.state as { selectedEquipment?: object };
  const isEquipped = Object.entries(selectedEquipment ?? {}).some(([key, value]) => key.endsWith('Id') && value === itemId);
  const plants = data.plants.state.plants as { potId?: unknown; substrateId?: unknown }[];
  const seated = plants.some((p) => p?.substrateId === itemId);
  return Math.max(isEquipped || seated ? 1 : 0, plants.filter((p) => p?.potId === itemId).length);
};

const getWorth = (data: SaveData): number =>
  [...getOwned(data)].reduce((sum, [id, count]) => sum + GOODS[id].price * count, data.game.state.profile.coins);

const shuffle = <T>(items: T[]): T[] => {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
};

/** Барахолка: игроки продают оборудование друг другу за игровые монеты. Имени продавца покупатель не видит */
export const createMarket = (db: DatabaseSync, journal: Journal) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_lots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      storage_id INTEGER NOT NULL,
      -- 0 – лот самой игры
      seller_id INTEGER NOT NULL,
      -- Номер запроса: повтор второй раз не выставит
      nonce TEXT NOT NULL,
      item_id TEXT NOT NULL,
      price INTEGER NOT NULL,
      fee INTEGER NOT NULL,
      -- С этого времени лот видят остальные
      opens_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'open',
      buyer_id INTEGER,
      closed_at INTEGER,
      UNIQUE (seller_id, nonce)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS market_by_state ON market_lots (state, expires_at);
    CREATE INDEX IF NOT EXISTS market_by_buyer ON market_lots (buyer_id);
    CREATE TABLE IF NOT EXISTS market_testers (player_id INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS market_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    -- На сколько ещё могло подорожать имущество игрока: монеты вместе с оборудованием
    CREATE TABLE IF NOT EXISTS market_worth (
      player_id INTEGER PRIMARY KEY,
      checked_at INTEGER NOT NULL,
      spare REAL NOT NULL,
      blocked_until INTEGER NOT NULL
    ) STRICT;
  `);
  const getSetting = db.prepare('SELECT value FROM market_settings WHERE name = ?');
  const setSetting = db.prepare('INSERT OR REPLACE INTO market_settings VALUES (?, ?)');
  const isTesterRow = db.prepare('SELECT 1 FROM market_testers WHERE player_id = ?');
  const addTester = db.prepare('INSERT OR IGNORE INTO market_testers VALUES (?)');
  const dropTester = db.prepare('DELETE FROM market_testers WHERE player_id = ?');
  const insertLot = db.prepare(`INSERT INTO market_lots (storage_id, seller_id, nonce, item_id, price, fee, opens_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const findByNonce = db.prepare('SELECT 1 FROM market_lots WHERE seller_id = ? AND nonce = ?');
  const selectLot = db.prepare('SELECT * FROM market_lots WHERE id = ?');
  const closeLot = db.prepare('UPDATE market_lots SET state = ?, buyer_id = ?, closed_at = ? WHERE id = ?');
  const countOpen = db.prepare("SELECT count(*) AS n FROM market_lots WHERE seller_id = ? AND state = 'open'");
  const countBuys = db.prepare("SELECT count(*) AS n FROM market_lots WHERE buyer_id = ? AND state = 'sold' AND closed_at > ?");
  const countRecent = db.prepare("SELECT count(*) AS n FROM market_lots WHERE buyer_id = ? AND item_id = ? AND state = 'sold' AND closed_at > ?");
  const countPair = db.prepare(`SELECT count(*) AS n FROM market_lots WHERE state = 'sold' AND closed_at > @since
    AND ((seller_id = @a AND buyer_id = @b) OR (seller_id = @b AND buyer_id = @a))`);
  const selectOffers = db.prepare(`SELECT id, seller_id, item_id, price FROM market_lots
    WHERE state = 'open' AND seller_id <> ? AND opens_at <= ? AND expires_at > ? ORDER BY id DESC LIMIT 200`);
  const selectMine = db.prepare("SELECT * FROM market_lots WHERE seller_id = ? AND state = 'open' ORDER BY id DESC");
  const selectHistory = db.prepare(`SELECT * FROM market_lots WHERE state <> 'open' AND (seller_id = @id OR buyer_id = @id) ORDER BY closed_at DESC, id DESC LIMIT 10`);
  const selectExpired = db.prepare("SELECT id FROM market_lots WHERE state = 'open' AND expires_at <= ?");
  const selectAllOpen = db.prepare("SELECT id FROM market_lots WHERE state = 'open'");
  const selectWorth = db.prepare('SELECT * FROM market_worth WHERE player_id = ?');
  const setWorth = db.prepare('INSERT OR REPLACE INTO market_worth VALUES (?, ?, ?, ?)');
  const selectReport = db.prepare(`SELECT count(*) AS deals, coalesce(sum(price), 0) AS coins, coalesce(sum(CASE WHEN seller_id = 0 THEN price ELSE fee END), 0) AS burned
    FROM market_lots WHERE state = 'sold' AND closed_at > ?`);
  const countAllOpen = db.prepare("SELECT count(*) AS n FROM market_lots WHERE state = 'open'");
  const countBlocked = db.prepare('SELECT count(*) AS n FROM market_worth WHERE blocked_until > ?');
  const selectPairs = db.prepare(`SELECT min(seller_id, buyer_id) AS a, max(seller_id, buyer_id) AS b, count(*) AS n FROM market_lots
    WHERE state = 'sold' AND seller_id <> 0 AND closed_at > ? GROUP BY a, b HAVING n >= ? ORDER BY n DESC LIMIT 20`);

  const isOpen = () => getSetting.get('mode')?.value === 'open';
  const isTester = (playerId: number) => isTesterRow.get(playerId) !== undefined;
  /** Пока барахолка закрыта, её видят только владелец и те, кого он пустил */
  const canEnter = (trader: Trader) => isOpen() || trader.isOwner || isTester(trader.id);
  const isBlocked = (playerId: number, nowMs: number) => Number(selectWorth.get(playerId)?.blocked_until ?? 0) > nowMs;

  const findProblem = ({ id, data, isFair, since, isTrial }: Trader, nowMs: number): AccessProblem | null => {
    if (!data) return 'no_save';
    if (isTrial) return 'dev';
    if (!isFair || isBlocked(id, nowMs)) return 'blocked';
    // Проверяющим ждать не нужно: барахолку испытывают на новых аккаунтах
    if (!isOpen()) return null;
    const { level, totalHarvests } = data.game.state.profile;
    if (level < ACCESS.level) return 'level';
    if (totalHarvests < ACCESS.harvests) return 'harvests';
    if (nowMs - since < ACCESS.days * DAY_MS) return 'days';
    return null;
  };

  /** Снимает лот и возвращает вещь хозяину. Вызывать внутри транзакции */
  const takeDown = (lotId: number, nowMs: number) => {
    const lot = selectLot.get(lotId)!;
    if (Number(lot.seller_id) === HOUSE) journal.discard(Number(lot.storage_id));
    else journal.giveBack(Number(lot.seller_id), Number(lot.storage_id));
    closeLot.run('returned', null, nowMs, lotId);
  };
  const takeDownAll = (rows: Record<string, unknown>[], nowMs: number) => {
    if (rows.length > 0) inTransaction(db, () => rows.forEach((row) => takeDown(Number(row.id), nowMs)));
  };

  /** Непроданное возвращается само */
  const sweep = (nowMs = Date.now()) => takeDownAll(selectExpired.all(nowMs), nowMs);

  /** Раз в день игра выставляет по одной вещи для каждого круга уровней */
  const stockHouse = (nowMs: number) => {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    if (findByNonce.get(HOUSE, `${day}-0`)) return;
    inTransaction(db, () => HOUSE_BANDS.forEach(([from, to], i) => {
      const fits = Object.entries(GOODS).filter(([, good]) => good.level >= from && good.level <= to);
      const [id, { type, price: full }] = fits[Math.floor(Math.random() * fits.length)];
      const price = Math.round((full * (80 + Math.floor(Math.random() * 11))) / 100);
      insertLot.run(journal.stock(HOUSE, { id, type, count: 1 }), HOUSE, `${day}-${i}`, id, price, 0, nowMs, nowMs + DAY_MS);
    }));
  };

  /** Двое торгуют только между собой: так передают вещи за настоящие деньги */
  const isPairTired = (a: number, b: number, nowMs: number) =>
    isOpen() && b !== HOUSE && Number(countPair.get({ a, b, since: nowMs - PAIR_MS })!.n) >= PAIR_DEALS;

  return {
    canEnter,
    sweep,

    /**
     * Вещи лежат на телефоне, и взломанная игра может вписать себе любую. Поэтому сервер считает, сколько стоит
     * всё имущество: покупка его не меняет, а лампа ниоткуда выглядит как внезапный доход. Сад от этого не страдает,
     * закрывается только торговля
     */
    watch(playerId: number, data: SaveData, previous: SaveData | null, nowMs = Date.now()) {
      const row = selectWorth.get(playerId);
      const from = previous ? getApplied(previous) : 0;
      const traded = journal.listBetween(playerId, from, getApplied(data)).reduce((sum, entry) =>
        entry.kind === 'deal' ? entry.items.reduce((s, item) => s + (GOODS[item.id]?.price ?? 0) * item.count, sum + entry.coins) : sum, 0);
      const gained = getWorth(data) - (previous ? getWorth(previous) : 0) - traded;
      const level = getLevel(data.game.version, previous?.game.state.profile.experience ?? 0) + 1;
      const hourly = getHourlyCoins(level);
      const hours = row ? Math.max(0, nowMs - Number(row.checked_at)) / HOUR_MS : 0;
      const top = SPARE_COINS + hourly * MAX_SAVED_HOURS;
      // Кто играл до барахолки, начинает с полным запасом: урожай за отлучку ещё впереди
      const before = row ? Number(row.spare) : previous ? top : SPARE_COINS;
      // Половину потраченного можно вернуть, если продать покупки
      const spare = Math.min(Math.max(before, top), before + hourly * hours) - (gained < 0 ? gained / 2 : gained);
      const blockedUntil = spare < 0 ? nowMs + BLOCK_MS : Number(row?.blocked_until ?? 0);
      setWorth.run(playerId, nowMs, Math.max(0, spare), blockedUntil);
    },

    describe(trader: Trader, nowMs = Date.now()) {
      if (!canEnter(trader)) return { isOpen: false as const };
      sweep(nowMs);
      stockHouse(nowMs);
      const { id } = trader;
      const tired = new Map<number, boolean>();
      const isHidden = (sellerId: number) => {
        if (!tired.has(sellerId)) tired.set(sellerId, isPairTired(id, sellerId, nowMs));
        return tired.get(sellerId)!;
      };
      return {
        isOpen: true as const,
        /** Работает только для проверяющих */
        isTest: !isOpen(),
        problem: findProblem(trader, nowMs),
        rules: { minPercent: MIN_PERCENT, maxPercent: MAX_PERCENT, feePercent: FEE * 100, maxLots: MAX_LOTS, buysPerDay: BUYS_PER_DAY, lotDays: LOT_MS / DAY_MS, resaleDays: RESALE_MS / DAY_MS, ...ACCESS },
        buysLeft: Math.max(0, BUYS_PER_DAY - Number(countBuys.get(id, nowMs - DAY_MS)!.n)),
        // Случайный порядок: из одинаковых вещей нельзя выбрать лот знакомого
        lots: shuffle(selectOffers.all(id, nowMs, nowMs).filter((lot) => !isHidden(Number(lot.seller_id))))
          .map((lot) => ({ id: Number(lot.id), itemId: String(lot.item_id), price: Number(lot.price), level: GOODS[String(lot.item_id)]?.level ?? 1 })),
        mine: selectMine.all(id).map((lot) => ({
          id: Number(lot.id), itemId: String(lot.item_id), price: Number(lot.price), fee: Number(lot.fee),
          isShown: Number(lot.opens_at) <= nowMs, expiresAt: Number(lot.expires_at),
        })),
        history: selectHistory.all({ id }).map((lot) => ({
          id: Number(lot.id), itemId: String(lot.item_id), at: Number(lot.closed_at),
          kind: lot.state === 'returned' ? 'returned' : Number(lot.seller_id) === id ? 'sold' : 'bought',
          coins: Number(lot.seller_id) === id ? Number(lot.price) - Number(lot.fee) : Number(lot.price),
        })),
        goods: Object.fromEntries(Object.entries(GOODS).map(([itemId, { price }]) => [itemId, price])),
      };
    },

    list(trader: Trader, itemId: unknown, percent: unknown, nonce: unknown, nowMs = Date.now()): ListResult {
      if (!canEnter(trader) || findProblem(trader, nowMs)) return 'closed';
      if (typeof itemId !== 'string' || !Object.hasOwn(GOODS, itemId) || typeof nonce !== 'string' || !NONCE.test(nonce)) return 'bad_request';
      if (!Number.isInteger(percent) || (percent as number) < MIN_PERCENT || (percent as number) > MAX_PERCENT) return 'bad_request';
      const { id } = trader;
      if (findByNonce.get(id, nonce)) return 'ok';
      if (Number(countOpen.get(id)!.n) >= MAX_LOTS) return 'limit';
      const data = trader.data!;
      const owned = journal.countOwned(id, data, itemId);
      if (owned < 1) return 'no_item';
      if (owned - countInUse(data, itemId) < 1) return 'in_use';
      if (owned - Number(countRecent.get(id, itemId, nowMs - RESALE_MS)!.n) < 1) return 'recent';
      const good = GOODS[itemId];
      const price = Math.round((good.price * (percent as number)) / 100);
      // Проверяющему ждать лот незачем
      const delay = isOpen() ? MIN_DELAY_MS + Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS) : 0;
      const opensAt = Math.round(nowMs + delay);
      inTransaction(db, () => {
        const storageId = journal.hold(id, data, { id: itemId, type: good.type, count: 1 })!;
        insertLot.run(storageId, id, nonce, itemId, price, Math.floor(price * FEE), opensAt, opensAt + LOT_MS);
      });
      return 'ok';
    },

    buy(trader: Trader, lotId: unknown, nowMs = Date.now()): BuyResult {
      if (!canEnter(trader) || findProblem(trader, nowMs)) return 'closed';
      const { id } = trader;
      const lot = Number.isSafeInteger(lotId) ? selectLot.get(lotId as number) : undefined;
      // Ответ потерялся, и игра спросила ещё раз
      if (lot?.state === 'sold' && Number(lot.buyer_id) === id) return 'ok';
      const sellerId = Number(lot?.seller_id);
      if (!lot || lot.state !== 'open' || sellerId === id || Number(lot.opens_at) > nowMs || Number(lot.expires_at) <= nowMs || isPairTired(id, sellerId, nowMs)) return 'gone';
      const data = trader.data!;
      if ((GOODS[String(lot.item_id)]?.level ?? 1) > data.game.state.profile.level) return 'level';
      if (Number(countBuys.get(id, nowMs - DAY_MS)!.n) >= BUYS_PER_DAY) return 'limit';
      let result: BuyResult = 'gone';
      inTransaction(db, () => {
        result = journal.sell(Number(lot.storage_id), id, data, Number(lot.price), Number(lot.fee));
        if (result === 'ok') closeLot.run('sold', id, nowMs, lot.id);
      });
      return result;
    },

    /** Снимает свой лот. Можно и тогда, когда торговля закрыта */
    cancel(playerId: number, lotId: number, nowMs = Date.now()): boolean {
      const lot = selectLot.get(lotId);
      if (Number(lot?.seller_id) !== playerId || lot!.state === 'sold') return false;
      if (lot!.state === 'open') takeDownAll([lot!], nowMs);
      return true;
    },

    /** Выключатель владельца. При закрытии все вещи возвращаются хозяевам */
    setOpen(open: boolean, nowMs = Date.now()) {
      if (open === isOpen()) return;
      inTransaction(db, () => {
        setSetting.run('mode', open ? 'open' : 'closed');
        if (!open) takeDownAll(selectAllOpen.all(), nowMs);
      });
    },

    setTester: (playerId: number, on: boolean) => void (on ? addTester : dropTester).run(playerId),
    isTester,

    /** Отчёт владельца за неделю */
    report(nowMs = Date.now()) {
      const { deals, coins, burned } = selectReport.get(nowMs - 7 * DAY_MS)!;
      return {
        isOpen: isOpen(),
        lots: Number(countAllOpen.get()!.n),
        deals: Number(deals), coins: Number(coins), burned: Number(burned),
        blocked: Number(countBlocked.get(nowMs)!.n),
        pairs: selectPairs.all(nowMs - PAIR_MS, PAIR_DEALS).map((row) => ({ players: [Number(row.a), Number(row.b)], deals: Number(row.n) })),
      };
    },
  };
};

export type Market = ReturnType<typeof createMarket>;
