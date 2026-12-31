import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from './database.ts';
import { getGardenPaid, getGardenShare, listAllPlants, listGardens } from './gardens.ts';
import { getHourlyCoins, getLevel, MAX_SAVED_HOURS, SPARE_COINS } from './fairness.ts';
import { GOODS } from './goods.ts';
import { getApplied } from './journal.ts';
import type { Journal } from './journal.ts';
import type { SaveData } from './saves.ts';
import { checkStrain, countCards, findCard, getOwnPrices, getSeedLevel, getSeedPrice, MAX_OWN_STRAINS } from './strains.ts';
import type { SoldStrain, StrainProblem } from './strains.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Цена в процентах от магазинной. Узкий коридор не даёт передать богатство через «горшок за миллион» */
export const MIN_PERCENT = 60;
export const MAX_PERCENT = 90;
/** Семена своих сортов продаются пакетами. Магазинной цены у них нет, поэтому процент – от оценки игры */
const PACK = 3;
const SEED_MIN_PERCENT = 100;
const SEED_MAX_PERCENT = 300;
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
export type ListResult = 'ok' | 'closed' | 'bad_request' | 'limit' | 'no_item' | 'in_use' | 'won' | 'recent' | 'few_seeds' | 'not_yours' | 'hidden' | 'seeds_closed' | StrainProblem;
export type BuyResult = 'ok' | 'closed' | 'gone' | 'limit' | 'level' | 'no_money' | 'bank_full';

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

/** Горшок и земля в настройках сада – только выбор для следующей посадки, сами вещи заняты растениями */
const SHARED_SLOTS = ['potId', 'substrateId'];

/** Сколько таких вещей стоит в садах. Прибор работает только в одном саду, поэтому двум нужны два */
const countInUse = (data: SaveData, itemId: string): number => {
  const slots = listGardens(data).flatMap(({ equipment }) => Object.entries(equipment).filter(([key, value]) => key.endsWith('Id') && value === itemId).map(([key]) => key));
  const devices = slots.filter((key) => !SHARED_SLOTS.includes(key)).length;
  const plants = listAllPlants(data);
  const isChosen = slots.length > devices || plants.some((p) => p.substrateId === itemId);
  return Math.max(isChosen ? 1 : 0, devices, plants.filter((p) => p.potId === itemId).length);
};

const getWorth = (data: SaveData): number => {
  const gear = [...getOwned(data)].reduce((sum, [id, count]) => sum + GOODS[id].price * count, data.game.state.profile.coins + getGardenPaid(data));
  const prices = getOwnPrices(data);
  const { inventory } = data.game.state as { inventory?: unknown };
  return (Array.isArray(inventory) ? inventory : []).reduce((sum, item) =>
    (prices.has(item?.id) && Number.isFinite(item.quantity) && item.quantity > 0 ? sum + prices.get(item.id)! * item.quantity : sum), gear);
};

const readStrain = (lot: Record<string, unknown>): SoldStrain | undefined => (lot.strain ? JSON.parse(String(lot.strain)) : undefined);

const shuffle = <T>(items: T[]): T[] => {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
};

/** Барахолка: игроки продают оборудование и семена своих сортов друг другу за игровые монеты. Имени продавца покупатель не видит */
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
    -- Жалобы на названия сортов
    CREATE TABLE IF NOT EXISTS market_reports (
      item_id TEXT NOT NULL,
      player_id INTEGER NOT NULL,
      PRIMARY KEY (item_id, player_id)
    ) STRICT;
    -- Сорта, которые владелец убрал с прилавка
    CREATE TABLE IF NOT EXISTS market_hidden (item_id TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
  `);
  // Карточка сорта. Базы, созданные до продажи семян, её не знают
  if (!db.prepare('PRAGMA table_info(market_lots)').all().some((column) => column.name === 'strain')) db.exec('ALTER TABLE market_lots ADD COLUMN strain TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS market_by_item ON market_lots (item_id)');
  const getSetting = db.prepare('SELECT value FROM market_settings WHERE name = ?');
  const setSetting = db.prepare('INSERT OR REPLACE INTO market_settings VALUES (?, ?)');
  const isTesterRow = db.prepare('SELECT 1 FROM market_testers WHERE player_id = ?');
  const addTester = db.prepare('INSERT OR IGNORE INTO market_testers VALUES (?)');
  const dropTester = db.prepare('DELETE FROM market_testers WHERE player_id = ?');
  const insertLot = db.prepare(`INSERT INTO market_lots (storage_id, seller_id, nonce, item_id, price, fee, opens_at, expires_at, strain)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const findByNonce = db.prepare('SELECT 1 FROM market_lots WHERE seller_id = ? AND nonce = ?');
  const selectLot = db.prepare('SELECT * FROM market_lots WHERE id = ?');
  const closeLot = db.prepare('UPDATE market_lots SET state = ?, buyer_id = ?, closed_at = ? WHERE id = ?');
  const countOpen = db.prepare("SELECT count(*) AS n FROM market_lots WHERE seller_id = ? AND state = 'open'");
  const countBuys = db.prepare("SELECT count(*) AS n FROM market_lots WHERE buyer_id = ? AND state = 'sold' AND closed_at > ?");
  const countRecent = db.prepare("SELECT count(*) AS n FROM market_lots WHERE buyer_id = ? AND item_id = ? AND state = 'sold' AND closed_at > ?");
  const countPair = db.prepare(`SELECT count(*) AS n FROM market_lots WHERE state = 'sold' AND closed_at > @since
    AND ((seller_id = @a AND buyer_id = @b) OR (seller_id = @b AND buyer_id = @a))`);
  const selectOffers = db.prepare(`SELECT id, seller_id, item_id, price, strain FROM market_lots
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
  const findOtherSeller = db.prepare('SELECT 1 FROM market_lots WHERE item_id = ? AND seller_id <> ? LIMIT 1');
  const selectOpenSeeds = db.prepare("SELECT id FROM market_lots WHERE state = 'open' AND strain IS NOT NULL");
  const selectOpenOf = db.prepare("SELECT id FROM market_lots WHERE state = 'open' AND item_id = ?");
  const addReport = db.prepare('INSERT OR IGNORE INTO market_reports VALUES (?, ?)');
  const hasReport = db.prepare('SELECT 1 FROM market_reports WHERE item_id = ? AND player_id = ?');
  const dropReports = db.prepare('DELETE FROM market_reports WHERE item_id = ?');
  const selectReported = db.prepare(`SELECT r.item_id, count(*) AS n, (SELECT strain FROM market_lots l WHERE l.item_id = r.item_id AND strain IS NOT NULL ORDER BY id DESC LIMIT 1) AS strain
    FROM market_reports r WHERE r.item_id NOT IN (SELECT item_id FROM market_hidden) GROUP BY r.item_id ORDER BY n DESC LIMIT 50`);
  const isHiddenStrain = db.prepare('SELECT 1 FROM market_hidden WHERE item_id = ?');
  const hideStrain = db.prepare('INSERT OR IGNORE INTO market_hidden VALUES (?, ?)');
  const showStrain = db.prepare('DELETE FROM market_hidden WHERE item_id = ?');
  const selectHidden = db.prepare('SELECT item_id, name FROM market_hidden LIMIT 50');
  const findStrainLot = db.prepare('SELECT strain FROM market_lots WHERE item_id = ? AND strain IS NOT NULL ORDER BY id DESC LIMIT 1');

  const isOpen = () => getSetting.get('mode')?.value === 'open';
  /** Семена открываются отдельно от оборудования. Проверяющие торгуют ими и до этого */
  const isSeedsOpen = () => getSetting.get('seeds')?.value === 'open';
  const canTradeSeeds = () => isSeedsOpen() || !isOpen();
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
      insertLot.run(journal.stock(HOUSE, { id, type, count: 1 }), HOUSE, `${day}-${i}`, id, price, 0, nowMs, nowMs + DAY_MS, null);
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
        entry.kind === 'deal' ? entry.items.reduce((s, item) => s + (item.strain ? getSeedPrice(item.strain.dna) : GOODS[item.id]?.price ?? 0) * item.count, sum + entry.coins) : sum, 0);
      const gained = getWorth(data) - (previous ? getWorth(previous) : 0) - traded;
      const level = getLevel(data.game.version, previous?.game.state.profile.experience ?? 0) + 1;
      const hourly = getHourlyCoins(level, getGardenShare(data, level));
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
        rules: { minPercent: MIN_PERCENT, maxPercent: MAX_PERCENT, feePercent: FEE * 100, maxLots: MAX_LOTS, buysPerDay: BUYS_PER_DAY, lotDays: LOT_MS / DAY_MS, resaleDays: RESALE_MS / DAY_MS, pack: PACK, seedMinPercent: SEED_MIN_PERCENT, seedMaxPercent: SEED_MAX_PERCENT, ...ACCESS },
        canTradeSeeds: canTradeSeeds(),
        buysLeft: Math.max(0, BUYS_PER_DAY - Number(countBuys.get(id, nowMs - DAY_MS)!.n)),
        // Случайный порядок: из одинаковых вещей нельзя выбрать лот знакомого
        lots: shuffle(selectOffers.all(id, nowMs, nowMs).filter((lot) => !isHidden(Number(lot.seller_id)) && !(lot.strain && hasReport.get(lot.item_id, id))))
          .map((lot) => {
            const strain = readStrain(lot);
            return {
              id: Number(lot.id), itemId: String(lot.item_id), price: Number(lot.price),
              level: strain ? getSeedLevel(strain.dna) : GOODS[String(lot.item_id)]?.level ?? 1, ...(strain && { strain }),
            };
          }),
        mine: selectMine.all(id).map((lot) => ({
          id: Number(lot.id), itemId: String(lot.item_id), price: Number(lot.price), fee: Number(lot.fee), name: readStrain(lot)?.name,
          isShown: Number(lot.opens_at) <= nowMs, expiresAt: Number(lot.expires_at),
        })),
        history: selectHistory.all({ id }).map((lot) => ({
          id: Number(lot.id), itemId: String(lot.item_id), at: Number(lot.closed_at), name: readStrain(lot)?.name,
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
      if (owned - journal.countWon(id, itemId) < 1) return 'won';
      if (owned - journal.countWon(id, itemId) - Number(countRecent.get(id, itemId, nowMs - RESALE_MS)!.n) < 1) return 'recent';
      const good = GOODS[itemId];
      const price = Math.round((good.price * (percent as number)) / 100);
      // Проверяющему ждать лот незачем
      const delay = isOpen() ? MIN_DELAY_MS + Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS) : 0;
      const opensAt = Math.round(nowMs + delay);
      inTransaction(db, () => {
        const storageId = journal.hold(id, data, { id: itemId, type: good.type, count: 1 })!;
        insertLot.run(storageId, id, nonce, itemId, price, Math.floor(price * FEE), opensAt, opensAt + LOT_MS, null);
      });
      return 'ok';
    },

    /** Продаёт пакет семян своего сорта. Карточку сервер собирает заново из сада продавца, телефон присылает только номер */
    listSeeds(trader: Trader, strainId: unknown, percent: unknown, nonce: unknown, nowMs = Date.now()): ListResult {
      if (!canEnter(trader) || findProblem(trader, nowMs)) return 'closed';
      if (!canTradeSeeds()) return 'seeds_closed';
      if (typeof strainId !== 'string' || typeof nonce !== 'string' || !NONCE.test(nonce)) return 'bad_request';
      if (!Number.isInteger(percent) || (percent as number) < SEED_MIN_PERCENT || (percent as number) > SEED_MAX_PERCENT) return 'bad_request';
      const { id } = trader;
      if (findByNonce.get(id, nonce)) return 'ok';
      if (Number(countOpen.get(id)!.n) >= MAX_LOTS) return 'limit';
      const data = trader.data!;
      const card = findCard(data, strainId);
      if (!card) return 'no_item';
      // Первым сорт выставляет тот, кто его вывел. Остальные могут продавать только его потомков
      if (findOtherSeller.get(strainId, id)) return 'not_yours';
      if (isHiddenStrain.get(strainId)) return 'hidden';
      const strain = checkStrain(card, nowMs);
      if (typeof strain === 'string') return strain;
      if (journal.countOwned(id, data, strainId) < PACK) return 'few_seeds';
      const price = Math.round((getSeedPrice(strain.dna) * PACK * (percent as number)) / 100);
      const delay = isOpen() ? MIN_DELAY_MS + Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS) : 0;
      const opensAt = Math.round(nowMs + delay);
      inTransaction(db, () => {
        const storageId = journal.hold(id, data, { id: strainId, type: 'seed', count: PACK, strain })!;
        insertLot.run(storageId, id, nonce, strainId, price, Math.floor(price * FEE), opensAt, opensAt + LOT_MS, JSON.stringify(strain));
      });
      return 'ok';
    },

    /** Жалоба на название. Пожаловавшийся этот сорт больше не видит */
    complain(trader: Trader, lotId: unknown): 'ok' | 'gone' {
      const lot = Number.isSafeInteger(lotId) && canEnter(trader) ? selectLot.get(lotId as number) : undefined;
      if (!lot?.strain || lot.state !== 'open' || Number(lot.seller_id) === trader.id) return 'gone';
      addReport.run(lot.item_id, trader.id);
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
      const strain = readStrain(lot);
      if ((strain ? getSeedLevel(strain.dna) : GOODS[String(lot.item_id)]?.level ?? 1) > data.game.state.profile.level) return 'level';
      if (strain && countCards(data) >= MAX_OWN_STRAINS && !findCard(data, strain.id)) return 'bank_full';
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
        // Пакеты проверяющих не должны попасть на общий прилавок раньше времени
        else if (!isSeedsOpen()) takeDownAll(selectOpenSeeds.all(), nowMs);
      });
    },

    /** Отдельный выключатель семян. При закрытии пакеты возвращаются хозяевам */
    setSeedsOpen(open: boolean, nowMs = Date.now()) {
      inTransaction(db, () => {
        setSetting.run('seeds', open ? 'open' : 'closed');
        if (!open) takeDownAll(selectOpenSeeds.all(), nowMs);
      });
    },

    /** Решение владельца по жалобам: убрать сорт с прилавка или оставить. Имена предков тоже видны, поэтому убирается весь сорт */
    judge(itemId: string, hidden: boolean, nowMs = Date.now()) {
      inTransaction(db, () => {
        if (hidden) {
          const lot = findStrainLot.get(itemId);
          if (!lot) return;
          hideStrain.run(itemId, readStrain(lot)!.name);
          takeDownAll(selectOpenOf.all(itemId), nowMs);
        } else showStrain.run(itemId);
        dropReports.run(itemId);
      });
    },

    setTester: (playerId: number, on: boolean) => void (on ? addTester : dropTester).run(playerId),
    isTester,

    /** Отчёт владельца за неделю */
    report(nowMs = Date.now()) {
      const { deals, coins, burned } = selectReport.get(nowMs - 7 * DAY_MS)!;
      return {
        isOpen: isOpen(),
        isSeedsOpen: isSeedsOpen(),
        complaints: selectReported.all().map((row) => {
          const strain = readStrain(row);
          return { itemId: String(row.item_id), name: strain?.name ?? '', parents: strain ? [...new Set([strain.motherName, strain.fatherName])] : [], count: Number(row.n) };
        }),
        hidden: selectHidden.all().map((row) => ({ itemId: String(row.item_id), name: String(row.name) })),
        lots: Number(countAllOpen.get()!.n),
        deals: Number(deals), coins: Number(coins), burned: Number(burned),
        blocked: Number(countBlocked.get(nowMs)!.n),
        pairs: selectPairs.all(nowMs - PAIR_MS, PAIR_DEALS).map((row) => ({ players: [Number(row.a), Number(row.b)], deals: Number(row.n) })),
      };
    },
  };
};

export type Market = ReturnType<typeof createMarket>;
