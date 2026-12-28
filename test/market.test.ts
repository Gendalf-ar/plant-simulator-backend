import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createAds } from '../src/ads.ts';
import { createApp } from '../src/app.ts';
import { createChannelRewards } from '../src/channels.ts';
import { createContest } from '../src/contest.ts';
import { openDatabase } from '../src/database.ts';
import { createDevMode } from '../src/devMode.ts';
import { createFairness } from '../src/fairness.ts';
import { createFriends } from '../src/friends.ts';
import { createJournal } from '../src/journal.ts';
import { createMarket } from '../src/market.ts';
import type { Trader } from '../src/market.ts';
import { createPlayerRemoval } from '../src/players.ts';
import { createRarity } from '../src/rarity.ts';
import { createReminders } from '../src/reminders.ts';
import { createSaves } from '../src/saves.ts';
import type { SaveData } from '../src/saves.ts';
import { createStats } from '../src/stats.ts';
import { createInitData } from '../src/telegram.ts';

const TOKEN = '1:test';
const OWNER = 1;
const DAY = 86_400_000;
const LAMP = 'led-t1'; // 1500 монет, 1 уровень

const create = () => {
  const db = openDatabase(':memory:');
  const saves = createSaves(db);
  const journal = createJournal(db);
  const friends = createFriends(db);
  const reminders = createReminders(db);
  const fairness = createFairness(db);
  const market = createMarket(db, journal);
  return { db, saves, journal, friends, reminders, fairness, market };
};

const garden = (coins: number, items: Record<string, number> = {}, { applied = 0, level = 10, harvests = 50, equipped = {}, plants = [] as object[] } = {}): SaveData => ({
  game: {
    state: {
      profile: { coins, experience: 0, level, totalHarvests: harvests },
      inventory: Object.entries(items).map(([id, quantity]) => ({ id, type: 'equipment', quantity })),
      selectedEquipment: equipped, journal: applied,
    },
    version: 5,
  },
  plants: { state: { plants }, version: 0 },
}) as unknown as SaveData;
const trader = (id: number, data: SaveData | null, more: Partial<Trader> = {}): Trader =>
  ({ id, data, isFair: true, since: 0, isOwner: false, isTrial: false, ...more });
const openInfo = (info: ReturnType<ReturnType<typeof createMarket>['describe']>) => {
  assert.ok(info.isOpen);
  return info;
};
/** Лоты игроков, без лотов самой игры */
const playerLots = (m: ReturnType<typeof create>, who: Trader, now: number) =>
  openInfo(m.market.describe(who, now)).lots.filter((l) => m.db.prepare('SELECT seller_id FROM market_lots WHERE id = ?').get(l.id)!.seller_id !== 0);

test('закрытую барахолку видят только владелец и проверяющие', () => {
  const m = create();
  const lamp = garden(5000, { [LAMP]: 1 });
  assert.deepEqual(m.market.describe(trader(5, lamp)), { isOpen: false });
  assert.equal(m.market.list(trader(5, lamp), LAMP, 80, 'nonce-0001'), 'closed');
  assert.equal(m.market.describe(trader(OWNER, lamp, { isOwner: true })).isOpen, true);
  m.market.setTester(5, true);
  // Новый аккаунт проверяющего не должен ждать неделю
  assert.equal(openInfo(m.market.describe(trader(5, garden(0, {}, { level: 1, harvests: 0 }), { since: Date.now() }))).problem, null);
  m.market.setTester(5, false);
  assert.equal(m.market.describe(trader(5, lamp)).isOpen, false);
});

test('продажа целиком: цена, сбор, повторы', () => {
  const m = create();
  m.market.setTester(5, true);
  m.market.setTester(6, true);
  const seller = trader(5, garden(0, { [LAMP]: 1 }));
  const buyer = trader(6, garden(5000));
  for (const percent of [59, 91, 75.5, '80', null]) assert.equal(m.market.list(seller, LAMP, percent, 'nonce-0001'), 'bad_request');
  for (const id of ['pot-small', 'pot-glazed', 'constructor', 'fertilizer-veg-basic']) assert.equal(m.market.list(seller, id, 80, 'nonce-0001'), 'bad_request');
  assert.equal(m.market.list(seller, LAMP, 80, 'nonce-0001'), 'ok');
  assert.equal(m.market.list(seller, LAMP, 80, 'nonce-0001'), 'ok');
  assert.equal(m.market.list(seller, LAMP, 80, 'nonce-0002'), 'no_item');
  const now = Date.now();
  const [lot, ...rest] = playerLots(m, buyer, now);
  assert.equal(rest.length, 0);
  assert.deepEqual([lot.itemId, lot.price], [LAMP, 1200]);
  assert.equal(playerLots(m, seller, now).length, 0, 'свой лот отдельно');
  assert.equal(m.market.buy(seller, lot.id), 'gone');
  assert.equal(m.market.buy(trader(6, garden(1199)), lot.id), 'no_money');
  assert.equal(m.market.buy(buyer, lot.id), 'ok');
  assert.equal(m.market.buy(buyer, lot.id), 'ok');
  assert.equal(m.market.cancel(5, lot.id), false);
  const entries = (id: number) => m.journal.listBetween(id, 0, 1e9).map((e) => (e.kind === 'deal' ? [e.coins, e.items.map((i) => i.count)] : null));
  assert.deepEqual(entries(6), [[-1200, [1]]]);
  assert.deepEqual(entries(5), [[0, [-1]], [1080, []]]);
  assert.equal(m.db.prepare('SELECT count(*) AS n FROM storage WHERE owner_id > 0').get()!.n, 0);
});

test('занятое и только что купленное не выставить, больше трёх лотов нельзя', () => {
  const m = create();
  for (const id of [5, 6]) m.market.setTester(id, true);
  assert.equal(m.market.list(trader(5, garden(0, { [LAMP]: 1 }, { equipped: { lightId: LAMP } })), LAMP, 80, 'nonce-0001'), 'in_use');
  const pots = garden(0, { 'pot-large': 3 }, { plants: [{ potId: 'pot-large' }, { potId: 'pot-large' }] });
  assert.equal(m.market.list(trader(5, pots), 'pot-large', 80, 'nonce-0002'), 'ok');
  assert.equal(m.market.list(trader(5, pots), 'pot-large', 80, 'nonce-0003'), 'in_use');
  const many = trader(5, garden(0, { [LAMP]: 9 }));
  assert.equal(m.market.list(many, LAMP, 80, 'nonce-0004'), 'ok');
  assert.equal(m.market.list(many, LAMP, 80, 'nonce-0005'), 'ok');
  assert.equal(m.market.list(many, LAMP, 80, 'nonce-0006'), 'limit');

  const now = Date.now();
  const lot = playerLots(m, trader(6, garden(9000)), now).find((l) => l.itemId === LAMP)!;
  m.market.buy(trader(6, garden(9000)), lot.id, now);
  const after = trader(6, garden(7800, { [LAMP]: 1 }, { applied: m.journal.getLast(6) }));
  assert.equal(m.market.list(after, LAMP, 80, 'nonce-0007', now), 'recent');
  assert.equal(m.market.list(after, LAMP, 80, 'nonce-0007', now + 7 * DAY + 1), 'ok');
});

test('открытая: доступ, задержка, чужой уровень, пять покупок в день, срок лота', () => {
  const m = create();
  m.market.setOpen(true);
  const now = Date.now();
  const old = { since: now - 8 * DAY };
  const problem = (data: SaveData | null, more = {}) => openInfo(m.market.describe(trader(9, data, { ...old, ...more }), now)).problem;
  assert.equal(problem(null), 'no_save');
  assert.equal(problem(garden(0, {}, { level: 7 })), 'level');
  assert.equal(problem(garden(0, {}, { harvests: 29 })), 'harvests');
  assert.equal(problem(garden(0), { since: now - DAY }), 'days');
  assert.equal(problem(garden(0), { isFair: false }), 'blocked');
  assert.equal(problem(garden(0)), null);

  const buyer = trader(50, garden(1e7, {}, { level: 8 }), old);
  // Продавцы разные, поэтому запрет частых сделок не мешает
  for (let id = 10; id < 17; id++) assert.equal(m.market.list(trader(id, garden(0, { [LAMP]: 1 }), old), LAMP, 60, 'nonce-0001', now), 'ok');
  assert.equal(m.market.list(trader(17, garden(0, { 'led-t4': 1 }), old), 'led-t4', 60, 'nonce-0001', now), 'ok');
  assert.equal(playerLots(m, buyer, now + 9 * 60_000).length, 0, 'первые 10 минут лотов не видно');
  const later = now + 61 * 60_000;
  const lots = playerLots(m, buyer, later);
  assert.equal(lots.length, 8);
  assert.equal(m.market.buy(buyer, lots.find((l) => l.itemId === 'led-t4')!.id, later), 'level');
  const lamps = lots.filter((l) => l.itemId === LAMP);
  assert.deepEqual(lamps.slice(0, 6).map((l) => m.market.buy(buyer, l.id, later)), ['ok', 'ok', 'ok', 'ok', 'ok', 'limit']);
  m.market.sweep(now + 4 * DAY);
  assert.equal(m.db.prepare("SELECT count(*) AS n FROM market_lots WHERE state = 'returned' AND seller_id > 0").get()!.n, 3);
  assert.equal(m.db.prepare('SELECT count(*) AS n FROM storage WHERE owner_id > 0').get()!.n, 0);
});

test('двое, торгующие между собой, перестают видеть лоты друг друга, а владелец видит пару', () => {
  const m = create();
  m.market.setOpen(true);
  let now = Date.now();
  const more = { since: 0 };
  for (let i = 0; i < 3; i++) {
    m.market.list(trader(5, garden(0, { [LAMP]: 5 }, { applied: m.journal.getLast(5) }), more), LAMP, 60, `nonce-000${i}`, now);
    now += DAY;
    const buyer = trader(6, garden(1e6, {}, { applied: m.journal.getLast(6) }), more);
    assert.equal(m.market.buy(buyer, playerLots(m, buyer, now)[0].id, now), 'ok');
  }
  m.market.list(trader(5, garden(0, { [LAMP]: 5 }, { applied: m.journal.getLast(5) }), more), LAMP, 60, 'nonce-0009', now);
  now += DAY;
  assert.equal(playerLots(m, trader(6, garden(1e6), more), now).length, 0);
  assert.equal(playerLots(m, trader(7, garden(1e6), more), now).length, 1, 'остальные видят');
  assert.deepEqual(m.market.report(now).pairs, [{ players: [5, 6], deals: 3 }]);
});

test('вещь ниоткуда закрывает торговлю, честная покупка – нет', () => {
  const m = create();
  m.market.setTester(5, true);
  const state = (id: number) => openInfo(m.market.describe(trader(id, garden(0)))).problem;
  let now = Date.now();
  m.market.watch(5, garden(50_000), null, now);
  m.market.watch(5, garden(34_000, { 'led-t3': 1 }), garden(50_000), now);
  assert.equal(state(5), null, 'купил лампу');
  m.market.watch(5, garden(34_000, { 'led-t3': 1, 'led-t7': 1 }), garden(34_000, { 'led-t3': 1 }), now);
  assert.equal(state(5), 'blocked', 'вписал себе лампу за 1,3 миллиона');

  // Вещь с барахолки пришла через журнал, поэтому доходом не считается
  m.market.setTester(6, true);
  const rich = garden(1e6);
  m.market.watch(6, garden(50_000), null, now);
  const lot = m.journal.stock(77, { id: 'led-t6', type: 'light', count: 1 });
  assert.equal(m.journal.sell(lot, 6, rich, 40_000, 100), 'ok');
  m.market.watch(6, garden(10_000, { 'led-t6': 1 }, { applied: m.journal.getLast(6) }), garden(50_000), now);
  assert.equal(state(6), null);
  now += DAY;
  m.market.watch(6, garden(265_000, {}, { applied: m.journal.getLast(6) }), garden(10_000, { 'led-t6': 1 }, { applied: m.journal.getLast(6) }), now);
  assert.equal(state(6), null, 'сдал её магазину за половину');
});

test('лоты игры: по одному на каждый круг уровней, раз в день, монеты никому не идут', () => {
  const m = create();
  const owner = trader(OWNER, garden(1e7, {}, { level: 25 }), { isOwner: true });
  const now = Date.parse('2027-01-10T10:00:00Z');
  const { lots } = openInfo(m.market.describe(owner, now));
  assert.equal(lots.length, 4);
  assert.deepEqual(openInfo(m.market.describe(owner, now + 1000)).lots.map((l) => l.id).sort(), lots.map((l) => l.id).sort());
  assert.equal(m.market.buy(owner, lots[0].id, now), 'ok');
  assert.equal(m.journal.getLast(0), 0);
  assert.equal(openInfo(m.market.describe(owner, now + DAY + 1000)).lots.length, 4, 'назавтра новые');
  assert.equal(m.db.prepare('SELECT count(*) AS n FROM storage').get()!.n, 4, 'непроданные не копятся');
});

const app = create();
const server = createApp({
  devMode: createDevMode(app.db, createSaves(app.db)), ...app, rarity: createRarity(app.db, app.journal), stats: createStats(app.db), contest: createContest(app.db), channelRewards: createChannelRewards(app.db),
  ads: createAds(app.db), removePlayer: createPlayerRemoval(app.db), ownerId: OWNER, botToken: TOKEN,
});
let base = '';
before(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  app.db.close();
});
const api = async (id: number, method: string, path: string, body?: object) => {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `tma ${createInitData({ id, first_name: `И${id}` }, TOKEN)}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};
const put = (id: number, baseRevision: number, data: object) => api(id, 'PUT', '/save', { baseRevision, device: 'a', data });

test('через сервер: владелец пускает друга, тот покупает, при закрытии вещи возвращаются', async () => {
  await put(OWNER, 0, garden(100, { [LAMP]: 3 }));
  await put(2, 0, garden(5000));
  assert.equal((await api(2, 'GET', '/admin/market')).status, 404);
  assert.equal((await api(2, 'GET', '/admin/stats')).status, 404);
  assert.equal((await api(OWNER, 'GET', '/admin/stats')).body.days.length, 14);
  assert.equal((await api(OWNER, 'PUT', '/admin/stats', {})).status, 405);
  assert.equal((await api(2, 'PUT', '/admin/market', { open: true })).status, 404);
  assert.equal((await api(2, 'GET', '/market')).body.isOpen, false);
  app.friends.accept(2, 'И2', app.friends.getInviteCode(OWNER)!);
  const friend = (await api(OWNER, 'GET', '/admin/market')).body.friends[0];
  assert.equal(friend.isTester, false);
  assert.equal((await api(OWNER, 'PUT', '/admin/market', { friendId: friend.id, tester: true })).body.friends[0].isTester, true);

  assert.equal((await api(OWNER, 'PUT', '/market', { itemId: LAMP, percent: 90, nonce: 'nonce-0001' })).body.result, 'ok');
  const mine = (await api(OWNER, 'PUT', '/market', { itemId: LAMP, percent: 90, nonce: 'nonce-0002' })).body.mine;
  assert.equal(mine.length, 2);
  const { body } = await api(2, 'GET', '/market');
  assert.ok(!JSON.stringify(body).includes('seller') && !JSON.stringify(body).includes('И1'), 'продавца не видно');
  const bought = await api(2, 'PUT', `/market/${mine[0].id}`);
  assert.equal(bought.body.result, 'ok');
  assert.equal(bought.body.history[0].kind, 'bought');

  const last = app.journal.getLast(OWNER);
  assert.equal((await put(OWNER, 1, garden(100, { [LAMP]: 3 }))).status, 423);
  assert.equal((await put(OWNER, 1, garden(100 + 1215, { [LAMP]: 1 }, { applied: last }))).status, 200);
  await api(OWNER, 'PUT', '/admin/market', { open: true });
  const report = (await api(OWNER, 'PUT', '/admin/market', { open: false })).body;
  assert.deepEqual([report.lots, report.deals, report.burned], [0, 1, 135]);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM storage').get()!.n, 0);
  assert.ok(app.journal.getLast(OWNER) > last, 'второй лот вернулся');
});

test('вместе с игроком удаляются его лоты', async () => {
  await put(3, 0, garden(100, { [LAMP]: 1 }));
  app.market.setTester(3, true);
  assert.equal((await api(3, 'PUT', '/market', { itemId: LAMP, percent: 70, nonce: 'nonce-0001' })).body.result, 'ok');
  assert.equal((await api(3, 'DELETE', '/me')).status, 200);
  for (const [table, column] of [['market_lots', 'seller_id'], ['market_testers', 'player_id'], ['market_worth', 'player_id'], ['storage', 'owner_id']]) {
    assert.equal(app.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = 3`).get()!.n, 0, table);
  }
});
