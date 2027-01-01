import { randomInt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { weekOf } from './contest.ts';
import { inTransaction } from './database.ts';
import { createJournal } from './journal.ts';
import type { SaveData } from './saves.ts';

export type RarityKind = 'seeds' | 'equipment' | 'decor' | 'frame';

export interface RarityItem {
  id: string;
  kind: RarityKind;
  /** Цена в жетонах */
  price: number;
  /** Сколько штук в одной покупке */
  count: number;
}

/** Наборы лавки. Каждый месяц следующий, потом по кругу: ни одна вещь не пропадает навсегда */
export const RARITY_SETS: readonly (readonly RarityItem[])[] = [
  [
    { id: 'can-copper', kind: 'equipment', price: 25, count: 1 },
    { id: 'tomato-comet', kind: 'seeds', price: 6, count: 3 },
    { id: 'weed-amethyst', kind: 'seeds', price: 6, count: 3 },
    { id: 'figure-fox', kind: 'decor', price: 10, count: 1 },
    { id: 'frame-leaves', kind: 'frame', price: 8, count: 1 },
  ],
  [
    { id: 'pot-glazed', kind: 'equipment', price: 25, count: 20 },
    { id: 'pepper-lantern', kind: 'seeds', price: 6, count: 3 },
    { id: 'cactus-ruby', kind: 'seeds', price: 6, count: 3 },
    { id: 'garland-stars', kind: 'decor', price: 10, count: 1 },
    { id: 'frame-gold', kind: 'frame', price: 8, count: 1 },
  ],
  [
    { id: 'led-dawn', kind: 'equipment', price: 25, count: 1 },
    { id: 'cucumber-pearl', kind: 'seeds', price: 6, count: 3 },
    { id: 'weed-amber', kind: 'seeds', price: 6, count: 3 },
    { id: 'figure-windmill', kind: 'decor', price: 10, count: 1 },
    { id: 'frame-berries', kind: 'frame', price: 8, count: 1 },
  ],
];
const ALL_ITEMS = RARITY_SETS.flat();
const findItem = (id: unknown) => ALL_ITEMS.find((i) => i.id === id);
/** Семена можно брать сколько угодно раз, остальное – один раз */
const isOnce = (item: RarityItem) => item.kind !== 'seeds';

export type TokenSource = 'event' | 'contest' | 'help' | 'orders' | 'recognized';
/** Сколько жетонов дают за раз и сколько раз в неделю */
const SOURCES: Record<TokenSource, { amount: number; perWeek: number }> = {
  event: { amount: 4, perWeek: 1 },
  contest: { amount: 3, perWeek: 1 },
  help: { amount: 1, perWeek: 3 },
  orders: { amount: 1, perWeek: 3 },
  recognized: { amount: 1, perWeek: 2 },
};
/** Жетон дают за каждые столько заказов */
const ORDERS_PER_TOKEN = 3;
/** Приз события можно забрать и позже, но не сколько угодно */
const EVENT_WEEKS = 8;

const HOUR_MS = 3600 * 1000;
/** Подобрать код перебором нельзя: после стольких ошибок нужно подождать час */
const MAX_WRONG_CODES = 10;
const MAX_CODES = 200;
/** Без похожих знаков: 0 и O, 1, I и L */
const CODE_LETTERS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 8;
const NONCE = /^[\w-]{8,64}$/;

/** Такой код открывает не вещь, а бета-режим */
export const BETA_CODE = 'beta';

export interface CodeInput {
  /** Номер вещи из лавки, BETA_CODE или null, если дарят жетоны */
  itemId: string | null;
  tokens: number;
  /** Сколько игроков могут ввести код */
  uses: number;
  note: string;
}

export const parseCode = (value: unknown): CodeInput | null => {
  const { itemId = null, tokens = 0, uses = 1, note = '' } = (value ?? {}) as Record<string, unknown>;
  if (itemId !== null && itemId !== BETA_CODE && !findItem(itemId)) return null;
  if (!Number.isInteger(tokens) || (tokens as number) < 0 || (tokens as number) > 50 || (itemId === null) === (tokens === 0)) return null;
  if (!Number.isInteger(uses) || (uses as number) < 1 || (uses as number) > 100) return null;
  if (typeof note !== 'string' || note.length > 100) return null;
  return { itemId: itemId as string | null, tokens: tokens as number, uses: uses as number, note: note.trim() };
};

export type CodeResult = 'ok' | 'unknown' | 'used' | 'owned' | 'wait';

/** Что игрок сделал в игре, по его сохранению. Телефону не верим, поэтому на каждую неделю есть предел */
const readActivity = ({ game }: SaveData) => {
  const { activity, event } = game.state as { activity?: { orders?: unknown; eventWeeks?: unknown; recognized?: unknown }; event?: { week?: unknown; claimed?: unknown } };
  const toCount = (value: unknown) => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0);
  const orders = Number(activity?.orders);
  // Приз текущей недели могли забрать ещё до появления жетонов
  const current = Array.isArray(event?.claimed) && event.claimed.includes('prize') ? [event.week] : [];
  const weeks = Array.isArray(activity?.eventWeeks) ? activity.eventWeeks.slice(-20) : [];
  return {
    orders: Number.isSafeInteger(orders) && orders > 0 ? orders : 0,
    recognized: toCount(activity?.recognized),
    eventWeeks: [...weeks, ...current].filter(Number.isSafeInteger) as number[],
  };
};

/** Жетоны за активность, лавка редкостей и подарочные коды */
export const createRarity = (db: DatabaseSync, journal = createJournal(db)) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tokens (
      player_id INTEGER NOT NULL,
      -- За что жетоны. Второй раз за то же самое не дадут
      reason TEXT NOT NULL,
      source TEXT NOT NULL,
      week INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      PRIMARY KEY (player_id, reason)
    ) STRICT;
    -- Вещи игрока. Какие из них уже лежат в инвентаре, помнит само сохранение игры
    CREATE TABLE IF NOT EXISTS deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      player_id INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      count INTEGER NOT NULL,
      price INTEGER NOT NULL,
      -- Повтор того же запроса второй раз ничего не купит
      nonce TEXT NOT NULL,
      UNIQUE (player_id, nonce)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      item_id TEXT,
      tokens INTEGER NOT NULL,
      uses INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS code_uses (
      code_id INTEGER NOT NULL,
      player_id INTEGER NOT NULL,
      PRIMARY KEY (code_id, player_id)
    ) STRICT;
  `);
  const addTokens = db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
  const countWeek = db.prepare('SELECT count(*) AS n FROM tokens WHERE player_id = ? AND source = ? AND week = ?');
  const countAll = db.prepare('SELECT count(*) AS n FROM tokens WHERE player_id = ? AND source = ?');
  const earned = db.prepare('SELECT coalesce(sum(amount), 0) AS n FROM tokens WHERE player_id = ?');
  const spent = db.prepare('SELECT coalesce(sum(price), 0) AS n FROM deliveries WHERE player_id = ?');
  const listDeliveries = db.prepare('SELECT id, item_id, count FROM deliveries WHERE player_id = ? ORDER BY id');
  const hasItem = db.prepare('SELECT 1 FROM deliveries WHERE player_id = ? AND item_id = ? LIMIT 1');
  const hasNonce = db.prepare('SELECT 1 FROM deliveries WHERE player_id = ? AND nonce = ?');
  const addDelivery = db.prepare('INSERT INTO deliveries (player_id, item_id, count, price, nonce) VALUES (?, ?, ?, ?, ?) RETURNING id');
  const findCode = db.prepare('SELECT id, item_id, tokens, uses, used FROM codes WHERE code = ?');
  const isUsedBy = db.prepare('SELECT 1 FROM code_uses WHERE code_id = ? AND player_id = ?');
  const addUse = db.prepare('INSERT INTO code_uses VALUES (?, ?)');
  const countUse = db.prepare('UPDATE codes SET used = used + 1 WHERE id = ?');
  const listCodes = db.prepare('SELECT id, code, item_id, tokens, uses, used, note, created_at FROM codes ORDER BY id DESC');
  const countCodes = db.prepare('SELECT count(*) AS n FROM codes');
  const addCode = db.prepare('INSERT INTO codes (code, item_id, tokens, uses, note, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  const removeCode = db.prepare('DELETE FROM codes WHERE id = ?');
  const forgetUses = db.prepare('DELETE FROM code_uses WHERE code_id = ?');
  const isTester = db.prepare('SELECT 1 FROM beta_testers WHERE player_id = ?');
  const addTester = db.prepare('INSERT INTO beta_testers VALUES (?, ?)');
  const removeTesters = db.prepare('DELETE FROM beta_testers WHERE code_id = ?');

  /** Записывает вещь и её номер в журнал. Вызывать внутри транзакции */
  const deliver = (playerId: number, item: RarityItem, price: number, nonce: string) =>
    journal.addDelivery(playerId, Number(addDelivery.get(playerId, item.id, item.count, price, nonce)!.id));

  /** Ошибки ввода кода по игрокам. После перезапуска счёт начинается заново */
  const wrongCodes = new Map<number, number[]>();
  const getWrong = (playerId: number, nowMs: number) => (wrongCodes.get(playerId) ?? []).filter((at) => at > nowMs - HOUR_MS);

  const getEarnedTimes = (playerId: number, source: TokenSource, week: number) => Number(countWeek.get(playerId, source, week)!.n);
  const give = (playerId: number, source: TokenSource, reason: string, nowMs: number): boolean => {
    const week = weekOf(nowMs);
    if (getEarnedTimes(playerId, source, week) >= SOURCES[source].perWeek) return false;
    return addTokens.run(playerId, `${source}:${reason}`, source, week, SOURCES[source].amount).changes > 0;
  };
  const getTokens = (playerId: number) => Number(earned.get(playerId)!.n) - Number(spent.get(playerId)!.n);

  const getMonth = (nowMs: number) => {
    const now = new Date(nowMs);
    return now.getUTCFullYear() * 12 + now.getUTCMonth();
  };
  const getSet = (nowMs: number) => RARITY_SETS[getMonth(nowMs) % RARITY_SETS.length];
  const isOwned = (playerId: number, item: RarityItem) => isOnce(item) && !!hasItem.get(playerId, item.id);

  return {
    /** Попытка в турнире недели */
    awardContest: (playerId: number, nowMs = Date.now()) => void give(playerId, 'contest', String(weekOf(nowMs)), nowMs),

    /** Полив сада друга */
    awardHelp(playerId: number, nowMs = Date.now()) {
      const week = weekOf(nowMs);
      give(playerId, 'help', `${week}:${getEarnedTimes(playerId, 'help', week) + 1}`, nowMs);
    },

    /** Жетоны с колеса удачи. В недельные пределы не входят */
    addPrize: (playerId: number, reason: string, amount: number, nowMs = Date.now()) =>
      void addTokens.run(playerId, reason, 'wheel', weekOf(nowMs), amount),

    /** Призы событий, заказы и узнанные сорта из сохранения. Лишнее за неделю не пропадает, а ждёт следующей */
    awardSave(playerId: number, data: SaveData, nowMs = Date.now()) {
      const { orders, eventWeeks, recognized } = readActivity(data);
      const week = weekOf(nowMs);
      // Неделя у игрока меняется по его часам, поэтому допускаем и следующую
      for (const w of eventWeeks) if (w > week - EVENT_WEEKS && w <= week + 1) give(playerId, 'event', String(w), nowMs);
      for (let n = Number(countAll.get(playerId, 'orders')!.n) + 1; n * ORDERS_PER_TOKEN <= orders; n++) {
        if (!give(playerId, 'orders', String(n), nowMs)) break;
      }
      for (let n = Number(countAll.get(playerId, 'recognized')!.n) + 1; n <= recognized; n++) {
        if (!give(playerId, 'recognized', String(n), nowMs)) break;
      }
    },

    describe(playerId: number, nowMs = Date.now()) {
      const month = getMonth(nowMs);
      const week = weekOf(nowMs);
      return {
        tokens: getTokens(playerId),
        endsAt: Date.UTC(Math.floor(month / 12), (month % 12) + 1, 1),
        stock: getSet(nowMs).map((item) => ({ ...item, isOwned: isOwned(playerId, item) })),
        // Открытая с прошлой версии игра нового источника не знает, поэтому без жетонов за него он не показывается
        week: (Object.keys(SOURCES) as TokenSource[]).filter((source) => source !== 'recognized' || Number(countAll.get(playerId, source)!.n) > 0).map((source) => ({
          source,
          earned: getEarnedTimes(playerId, source, week) * SOURCES[source].amount,
          max: SOURCES[source].perWeek * SOURCES[source].amount,
        })),
        deliveries: listDeliveries.all(playerId).map((row) => {
          const itemId = String(row.item_id);
          return { id: Number(row.id), itemId, kind: findItem(itemId)?.kind ?? null, count: Number(row.count) };
        }),
      };
    },

    /** false – вещи нет в этом месяце, она уже есть у игрока или не хватает жетонов */
    buy(playerId: number, itemId: unknown, nonce: unknown, nowMs = Date.now()): boolean {
      if (typeof nonce !== 'string' || !NONCE.test(nonce)) return false;
      if (hasNonce.get(playerId, nonce)) return true;
      const item = getSet(nowMs).find((i) => i.id === itemId);
      if (!item || isOwned(playerId, item) || getTokens(playerId) < item.price) return false;
      inTransaction(db, () => deliver(playerId, item, item.price, nonce));
      return true;
    },

    useCode(playerId: number, input: unknown, nowMs = Date.now()): { result: CodeResult; tokens?: number; itemId?: string } {
      const wrong = getWrong(playerId, nowMs);
      if (wrong.length >= MAX_WRONG_CODES) return { result: 'wait' };
      const text = typeof input === 'string' ? input.slice(0, 40).toUpperCase().replace(/[^0-9A-Z]/g, '') : '';
      const code = findCode.get(text);
      if (!code) {
        wrongCodes.set(playerId, [...wrong, nowMs]);
        return { result: 'unknown' };
      }
      const id = Number(code.id);
      const isBeta = code.item_id === BETA_CODE;
      if (isBeta && isTester.get(playerId)) return { result: 'owned', itemId: BETA_CODE };
      if (isUsedBy.get(id, playerId) || Number(code.used) >= Number(code.uses)) return { result: 'used' };
      const item = findItem(code.item_id);
      // Код остаётся целым: его можно отдать другу
      if (item && isOwned(playerId, item)) return { result: 'owned' };
      const tokens = Number(code.tokens);
      inTransaction(db, () => {
        addUse.run(id, playerId);
        countUse.run(id);
        if (isBeta) addTester.run(playerId, id);
        else if (item) deliver(playerId, item, 0, `code:${id}`);
        else addTokens.run(playerId, `code:${id}`, 'code', weekOf(nowMs), tokens);
      });
      if (isBeta) return { result: 'ok', itemId: BETA_CODE };
      return item ? { result: 'ok', itemId: item.id } : { result: 'ok', tokens };
    },

    listCodes: () => ({
      items: [{ id: BETA_CODE, kind: 'beta' }, ...ALL_ITEMS.map(({ id, kind }) => ({ id, kind }))],
      codes: listCodes.all().map((row) => ({
        id: Number(row.id), code: String(row.code), itemId: row.item_id === null ? null : String(row.item_id), tokens: Number(row.tokens),
        uses: Number(row.uses), used: Number(row.used), note: String(row.note), createdAt: Number(row.created_at),
      })),
    }),

    /** false – кодов слишком много, старые нужно удалить */
    createCode({ itemId, tokens, uses, note }: CodeInput, nowMs = Date.now()): boolean {
      if (Number(countCodes.get()!.n) >= MAX_CODES) return false;
      const code = Array.from({ length: CODE_LENGTH }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join('');
      addCode.run(code, itemId, tokens, uses, note, nowMs);
      return true;
    },

    /** Подарки, которые по коду уже получили, остаются у игроков. Бета-режим включить снова уже нельзя, а выйти из него можно */
    removeCode: (id: number) => inTransaction(db, () => {
      removeCode.run(id);
      forgetUses.run(id);
      removeTesters.run(id);
    }),
  };
};

export type Rarity = ReturnType<typeof createRarity>;
