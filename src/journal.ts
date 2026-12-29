import type { DatabaseSync } from 'node:sqlite';
import { inTransaction } from './database.ts';
import type { SaveData } from './saves.ts';
import type { SoldStrain } from './strains.ts';

/** Вещь в сделке. type – раздел магазина, у семян seed. Отрицательное число – вещь уходит */
export interface DealItem {
  id: string;
  type: string;
  count: number;
  /** Карточка сорта, который вывел игрок: без неё покупатель не узнает, что вырастет */
  strain?: SoldStrain;
}

/** Запись в том виде, в каком её получает игра */
export type JournalEntry =
  | { id: number; kind: 'delivery'; deliveryId: number }
  | { id: number; kind: 'deal'; coins: number; items: DealItem[] };

/** Вещь на складе: у продавца её уже нет, у покупателя ещё нет */
export interface StoredItem {
  id: number;
  ownerId: number;
  item: DealItem;
}

/** Столько записей игра получает за один раз. Остальные придут в ответ на следующее сохранение */
const PAGE = 200;

/** До какой записи дошёл этот сад. Сохранения, сделанные до появления журнала, не дошли ни до какой */
export const getApplied = ({ game }: SaveData): number => {
  const { journal } = game.state as { journal?: unknown };
  return Number.isSafeInteger(journal) && (journal as number) > 0 ? (journal as number) : 0;
};

/**
 * Журнал сделок. Сад хранится на телефоне, поэтому любую сделку сервер сначала записывает у себя под своим номером,
 * а сад без последних записей не принимает: старая копия не вернёт проданное, игра применит к ней пропущенные записи
 */
export const createJournal = (db: DatabaseSync) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS journal (
      -- Номера не повторяются даже после удаления игрока
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      player_id INTEGER NOT NULL,
      -- Повтор того же действия второй записи не создаст
      reason TEXT NOT NULL,
      delivery_id INTEGER,
      coins INTEGER NOT NULL,
      items TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (player_id, reason)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS storage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL,
      item TEXT NOT NULL
    ) STRICT;
    -- Сколько раз за день журнал вмешался. Без номеров игроков
    CREATE TABLE IF NOT EXISTS journal_days (
      day TEXT NOT NULL,
      event TEXT NOT NULL,
      n INTEGER NOT NULL,
      PRIMARY KEY (day, event)
    ) STRICT;
  `);
  const add = db.prepare('INSERT INTO journal (player_id, reason, delivery_id, coins, items, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  const has = db.prepare('SELECT 1 FROM journal WHERE player_id = ? AND reason = ?');
  const selectAfter = db.prepare('SELECT id, delivery_id, coins, items FROM journal WHERE player_id = ? AND id > ? ORDER BY id LIMIT ?');
  const selectWon = db.prepare("SELECT items FROM journal WHERE player_id = ? AND reason LIKE 'wheel:%'");
  const selectLast = db.prepare('SELECT max(id) AS id FROM journal WHERE player_id = ?');
  const selectTop = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'journal'");
  const sumCoins = db.prepare('SELECT coalesce(sum(coins), 0) AS n FROM journal WHERE player_id = ? AND id > ? AND id <= ?');
  const store = db.prepare('INSERT INTO storage (owner_id, item) VALUES (?, ?) RETURNING id');
  const selectStored = db.prepare('SELECT owner_id, item FROM storage WHERE id = ?');
  const unstore = db.prepare('DELETE FROM storage WHERE id = ?');
  const countEvent = db.prepare('INSERT INTO journal_days VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1');

  const countSince = db.prepare('SELECT count(*) AS n FROM journal WHERE created_at > ?');
  const sumEvents = db.prepare('SELECT event, sum(n) AS n FROM journal_days WHERE day > ? GROUP BY event');

  const write = (playerId: number, reason: string, coins: number, items: DealItem[], deliveryId: number | null = null) =>
    void add.run(playerId, reason, deliveryId, coins, JSON.stringify(items), Date.now());

  const listAfter = (playerId: number, id: number, limit = PAGE): JournalEntry[] =>
    selectAfter.all(playerId, id, limit).map((row) =>
      row.delivery_id === null
        ? { id: Number(row.id), kind: 'deal', coins: Number(row.coins), items: JSON.parse(String(row.items)) }
        : { id: Number(row.id), kind: 'delivery', deliveryId: Number(row.delivery_id) });

  /** Сколько монет и вещей у игрока на самом деле: сохранение вместе со сделками, которых в нём ещё нет */
  const readOwned = (playerId: number, data: SaveData, itemId?: string) => {
    let { coins } = data.game.state.profile;
    const { inventory } = data.game.state as { inventory?: unknown };
    let count = (Array.isArray(inventory) ? inventory : [])
      .filter((i) => i?.id === itemId && Number.isFinite(i.quantity))
      .reduce((sum, i) => sum + i.quantity, 0);
    for (const entry of listAfter(playerId, getApplied(data), -1)) {
      if (entry.kind !== 'deal') continue;
      coins += entry.coins;
      for (const item of entry.items) if (item.id === itemId) count += item.count;
    }
    return { coins, count };
  };

  const getStored = (storageId: number): StoredItem | null => {
    const row = selectStored.get(storageId);
    return row ? { id: storageId, ownerId: Number(row.owner_id), item: JSON.parse(String(row.item)) } : null;
  };

  return {
    /** Подарок колеса удачи: монеты и вещи. Второй раз по той же причине не выдаётся */
    grant: (playerId: number, reason: `wheel:${number}`, coins: number, items: DealItem[]) => write(playerId, reason, coins, items),

    /** Сколько таких вещей игрок выиграл на колесе. Продать их другим игрокам нельзя */
    countWon: (playerId: number, itemId: string): number =>
      selectWon.all(playerId).flatMap((row) => JSON.parse(String(row.items)) as DealItem[]).filter((item) => item.id === itemId).reduce((sum, item) => sum + item.count, 0),

    /** Вещь из лавки редкостей. Вызывается внутри той же транзакции, что и сама покупка */
    addDelivery: (playerId: number, deliveryId: number) => write(playerId, `delivery:${deliveryId}`, 0, [], deliveryId),

    /** Последняя запись игрока. 0 – записей нет */
    getLast: (playerId: number): number => Number(selectLast.get(playerId)!.id ?? 0),

    /**
     * Чего не хватает этому саду. null – всё учтено.
     * rewindTo – сад называет номер, которого ещё не было: базу восстановили из копии
     */
    findMissed(playerId: number, data: SaveData): { entries: JournalEntry[]; rewindTo?: number } | null {
      const applied = getApplied(data);
      const top = Number(selectTop.get()?.seq ?? 0);
      if (applied > top) return { entries: [], rewindTo: top };
      const entries = listAfter(playerId, applied);
      // Прежние версии игры журнала не знают. Вещи из лавки они забирают сами, поэтому им хватает и этого
      if (!('journal' in data.game.state) && entries.every((entry) => entry.kind === 'delivery')) return null;
      return entries.length > 0 ? { entries } : null;
    },

    /** Монеты по сделкам, которые сад учёл между двумя сохранениями: они заработаны не урожаем */
    sumCoins: (playerId: number, from: number, to: number): number => Number(sumCoins.get(playerId, from, to)!.n),

    count: (event: 'missed' | 'rewound' | 'forced', nowMs = Date.now()) =>
      void countEvent.run(new Date(nowMs).toISOString().slice(0, 10), event),

    /** Строка для статистики владельца: как журнал работал последние 7 дней */
    describe(nowMs = Date.now()): string {
      const since = nowMs - 7 * 86_400_000;
      const written = Number(countSince.get(since)!.n);
      const events = new Map(sumEvents.all(new Date(since).toISOString().slice(0, 10)).map((r) => [String(r.event), Number(r.n)]));
      const troubles = (events.get('forced') ?? 0) + (events.get('rewound') ?? 0);
      return `Журнал вещей за 7 дней: записей ${written}, сад догонял сделки ${events.get('missed') ?? 0}, спорных случаев ${troubles}`;
    },

    getStored,

    /** Сколько у игрока таких вещей вместе со сделками, которых в его саду ещё нет */
    countOwned: (playerId: number, data: SaveData, itemId: string): number => readOwned(playerId, data, itemId).count,

    /** Записи, которые сад учёл между двумя сохранениями */
    listBetween: (playerId: number, from: number, to: number): JournalEntry[] => listAfter(playerId, from, -1).filter((entry) => entry.id <= to),

    /** Кладёт на склад новую вещь. Возвращает её номер там */
    stock: (ownerId: number, item: DealItem): number => Number(store.get(ownerId, JSON.stringify(item))!.id),

    /** Убирает вещь со склада насовсем */
    discard: (storageId: number) => void unstore.run(storageId),

    /** Забирает вещь у игрока на склад. Возвращает её номер там или null, если такой вещи у игрока нет */
    hold(playerId: number, data: SaveData, item: DealItem): number | null {
      if (!Number.isSafeInteger(item.count) || item.count < 1 || readOwned(playerId, data, item.id).count < item.count) return null;
      let storageId = 0;
      inTransaction(db, () => {
        storageId = Number(store.get(playerId, JSON.stringify(item))!.id);
        write(playerId, `hold:${storageId}`, 0, [{ ...item, count: -item.count }]);
      });
      return storageId;
    },

    /** Возвращает вещь со склада хозяину */
    giveBack(playerId: number, storageId: number): boolean {
      const reason = `back:${storageId}`;
      if (has.get(playerId, reason)) return true;
      const stored = getStored(storageId);
      if (stored?.ownerId !== playerId) return false;
      inTransaction(db, () => {
        unstore.run(storageId);
        write(playerId, reason, 0, [stored.item]);
      });
      return true;
    },

    /** Продаёт вещь со склада: у обоих всё меняется сразу или не меняется ничего. fee – сбор, эти монеты исчезают */
    sell(storageId: number, buyerId: number, buyer: SaveData, price: number, fee: number): 'ok' | 'gone' | 'no_money' {
      const reason = `buy:${storageId}`;
      if (has.get(buyerId, reason)) return 'ok';
      const stored = getStored(storageId);
      if (!stored || stored.ownerId === buyerId) return 'gone';
      if (!Number.isSafeInteger(price) || !Number.isSafeInteger(fee) || fee < 0 || price <= fee) throw new RangeError('bad_price');
      if (readOwned(buyerId, buyer).coins < price) return 'no_money';
      inTransaction(db, () => {
        unstore.run(storageId);
        write(buyerId, reason, -price, [stored.item]);
        // У лотов самой игры хозяина нет, их монеты просто исчезают
        if (stored.ownerId > 0) write(stored.ownerId, `sold:${storageId}`, price - fee, []);
      });
      return 'ok';
    },
  };
};

export type Journal = ReturnType<typeof createJournal>;
