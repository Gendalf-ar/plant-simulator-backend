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
import { createWheel } from '../src/wheel.ts';
import { createRarity } from '../src/rarity.ts';
import { createReminders } from '../src/reminders.ts';
import { createSaves } from '../src/saves.ts';
import type { SaveData } from '../src/saves.ts';
import { SEED_POOLS } from '../src/seedPools.ts';
import { createStats } from '../src/stats.ts';
import { checkStrain, getSeedPrice } from '../src/strains.ts';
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
  devMode: createDevMode(app.db, createSaves(app.db)), ...app, rarity: createRarity(app.db, app.journal), wheel: createWheel(app.db, app.journal, createRarity(app.db, app.journal)), stats: createStats(app.db), contest: createContest(app.db), channelRewards: createChannelRewards(app.db),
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

const TOMATO = 'tomato-own-abc123def';
/** Сорт с генами из игры. Семя стоит price монет */
const card = (more: object = {}, dna: object = {}) => ({
  id: TOMATO, name: 'Бабушкин', category: 'tomato',
  dna: {
    genes: { speed: [3, 4], yield: [3, 3], price: [3, 3], hardiness: [3, 3], thrift: [3, 3], color: ['red', 'red'] },
    base: [{ growth: 180, level: 1 }, { growth: 180, level: 1 }], auto: [true, true], form: ['round', 'round'], ...dna,
  },
  ideal: IDEAL, motherId: 'tomato-own-mother1', fatherId: SEED_POOLS.tomato.ids[0], motherName: 'Мама', fatherName: 'Папа',
  generation: { kind: 'F', n: 1 }, family: 'a+b', note: 'секрет', createdAt: 1, ...more,
});
const IDEAL = Object.entries(SEED_POOLS.tomato.ideal).reduce<Record<string, any>>((all, [path, [min]]) => {
  const [key, inner] = path.split('.');
  return { ...all, [key]: inner ? { ...all[key], [inner]: min } : min };
}, {});
const breeder = (cards: object[], seeds: Record<string, number>, coins = 0, options: { level?: number; applied?: number } = {}) => {
  const data = garden(coins, seeds, options);
  (data.game.state as Record<string, unknown>).ownStrains = cards;
  return data;
};
const PRICE = getSeedPrice(card().dna as never) * 3;

test('семена своего сорта: пакет, цена, карточка без заметок, возврат', () => {
  const m = create();
  for (const id of [5, 6, 7]) m.market.setTester(id, true);
  const seller = trader(5, breeder([card()], { [TOMATO]: 7 }));
  const sell = (percent: unknown, nonce: string, who = seller) => m.market.listSeeds(who, TOMATO, percent, nonce);
  for (const percent of [99, 301, 150.5, null]) assert.equal(sell(percent, 'nonce-0001'), 'bad_request');
  assert.equal(m.market.list(seller, TOMATO, 80, 'nonce-0001'), 'bad_request', 'как оборудование семена не продать');
  assert.equal(m.market.listSeeds(seller, 'tomato-own-stranger1', 150, 'nonce-0001'), 'no_item');
  assert.equal(sell(200, 'nonce-0001'), 'ok');
  assert.equal(sell(200, 'nonce-0001'), 'ok');
  assert.equal(sell(200, 'nonce-0002'), 'ok');
  assert.equal(sell(200, 'nonce-0003'), 'few_seeds', 'из семи семян выходит два пакета');

  const buyer = trader(6, garden(5000));
  const now = Date.now();
  const lots = playerLots(m, buyer, now);
  assert.equal(lots.length, 2);
  assert.equal(lots[0].price, PRICE * 2);
  assert.equal(lots[0].strain!.motherId, 'bred-tomato-own-mother1', 'предков продавца не найти');
  assert.ok(!JSON.stringify(lots).includes('секрет'));
  assert.equal(m.market.buy(trader(6, breeder(Array.from({ length: 60 }, (_, i) => card({ id: `tomato-own-aaaaaa${i}` })), {}, 5000)), lots[0].id), 'bank_full');
  assert.equal(m.market.buy(buyer, lots[0].id), 'ok');
  const [entry] = m.journal.listBetween(6, 0, 1e9);
  assert.ok(entry.kind === 'deal' && entry.items[0].strain!.name === 'Бабушкин' && entry.items[0].count === 3 && entry.coins === -PRICE * 2);

  // Купивший не может торговать чужим сортом, автор – может и дальше
  assert.equal(sell(150, 'nonce-0001', trader(6, breeder([card()], { [TOMATO]: 9 }, 0, { applied: m.journal.getLast(6) }))), 'not_yours');
  assert.equal(m.market.cancel(5, lots[1].id), true);
  const back = m.journal.listBetween(5, 0, 1e9).at(-1)!;
  assert.ok(back.kind === 'deal' && back.items[0].count === 3 && back.items[0].strain, 'вернулось вместе с карточкой');
  assert.equal(sell(150, 'nonce-0004'), 'ok');
});

test('поддельный сорт и плохое название на прилавок не попадают', () => {
  const m = create();
  m.market.setTester(5, true);
  const tryCard = (more: object, dna?: object) => m.market.listSeeds(trader(5, breeder([card(more, dna)], { [TOMATO]: 9 })), TOMATO, 150, 'nonce-0001');
  const { genes } = card().dna;
  for (const dna of [
    { genes: { ...genes, yield: [9, 9] } }, { genes: { ...genes, yield: [5] } }, { genes: null },
    { base: [{ growth: 1440, level: 1 }, { growth: 1, level: 1 }] }, { base: 'x' }, { resin: [5, 5] }, { form: undefined }, { form: ['star', 'star'] }, { auto: [1, 1] },
  ]) assert.equal(tryCard({}, dna), 'bad_strain', JSON.stringify(dna));
  for (const more of [
    { category: 'weed' }, { category: 'constructor' }, { ideal: { ...IDEAL, tempMin: -50 } }, { ideal: null }, { motherId: '__proto__' }, { motherId: 7 },
    { generation: { kind: 'Z', n: 1 } }, { generation: { kind: 'F', n: 1e9 } }, { family: '<b>' }, { recurrent: 'x' },
  ]) assert.equal(tryCard(more), 'bad_strain', JSON.stringify(more));
  for (const name of ['', ' x', 'x'.repeat(40), '12', 'пиши @vasya', 't.me/shop', 'Сорт 500 рублей', '8 916 123-45-67', 'Хуёвый', 'xyй', 'б л я д ь', 'Сука', 'Томат 💰']) {
    assert.equal(tryCard({ name }), 'bad_name', name);
  }
  assert.equal(tryCard({ motherName: 'пиздец' }), 'bad_name');
  for (const name of ['Лапа барсука', 'Черри × Бычье сердце №12', 'Застрахуй-ка', "Girl's Best #4", 'Хлебный', 'Небо', 'Ребус', 'Учебный', 'Колыбель']) {
    const problem = tryCard({ name });
    assert.equal(problem, name === 'Застрахуй-ка' ? 'bad_name' : 'ok', name);
    if (problem === 'ok') m.db.exec('DELETE FROM market_lots; DELETE FROM storage; DELETE FROM journal');
  }
});

test('семена открываются отдельно, жалобы решает владелец', () => {
  const m = create();
  for (const id of [5, 6]) m.market.setTester(id, true);
  const seller = trader(5, breeder([card()], { [TOMATO]: 30 }));
  assert.equal(m.market.listSeeds(seller, TOMATO, 150, 'nonce-0001'), 'ok');
  m.market.setOpen(true);
  assert.equal(openInfo(m.market.describe(seller)).mine.length, 0, 'пакет проверяющего вернулся');
  assert.equal(openInfo(m.market.describe(seller)).canTradeSeeds, false);
  const late = 8 * DAY;
  const old = { since: 0 };
  assert.equal(m.market.listSeeds({ ...seller, ...old }, TOMATO, 150, 'nonce-0002', Date.now() + late), 'seeds_closed');
  m.market.setSeedsOpen(true);
  assert.equal(m.market.listSeeds(seller, TOMATO, 150, 'nonce-0002'), 'ok');
  const now = Date.now() + 2 * 3_600_000;
  const buyer = trader(6, garden(9000));
  const [lot] = playerLots(m, buyer, now);
  assert.equal(m.market.complain(seller, lot.id), 'gone');
  assert.equal(m.market.complain(buyer, lot.id), 'ok');
  assert.equal(playerLots(m, buyer, now).length, 0);
  assert.equal(playerLots(m, trader(7, garden(0)), now).length, 1, 'остальные видят');
  assert.deepEqual(m.market.report().complaints, [{ itemId: TOMATO, name: 'Бабушкин', parents: ['Мама', 'Папа'], count: 1 }]);
  m.market.judge(TOMATO, true);
  assert.equal(m.market.report().complaints.length, 0);
  assert.equal(m.market.report().hidden.length, 1);
  assert.equal(m.market.listSeeds(seller, TOMATO, 150, 'nonce-0003'), 'hidden');
  assert.equal(m.market.buy(trader(7, garden(9000)), lot.id, now), 'gone');
  m.market.judge(TOMATO, false);
  assert.equal(m.market.listSeeds(seller, TOMATO, 150, 'nonce-0003'), 'ok');
  m.market.setSeedsOpen(false);
  assert.equal(openInfo(m.market.describe(seller)).mine.length, 0);
});

test('покупка дорогих семян не выглядит накруткой, семена ниоткуда – выглядят', () => {
  const m = create();
  for (const id of [5, 6]) m.market.setTester(id, true);
  const fresh = breeder([], {}, 1000, { level: 1 });
  m.market.watch(6, fresh, null);
  const rich = breeder([card()], { [TOMATO]: 9 });
  m.market.listSeeds(trader(5, rich), TOMATO, 300, 'nonce-0001');
  const [lot] = playerLots(m, trader(6, fresh), Date.now());
  assert.equal(m.market.buy(trader(6, fresh), lot.id), 'ok');
  const after = breeder([card({ isBought: true })], { [TOMATO]: 3 }, 1000 - PRICE * 3, { level: 1, applied: m.journal.getLast(6) });
  const spare = () => Number(m.db.prepare('SELECT spare FROM market_worth WHERE player_id = 6').get()!.spare);
  const before = spare();
  m.market.watch(6, after, fresh);
  assert.ok(Math.abs(spare() - before) < 1, `${spare()} ${before}`);
  m.market.watch(6, breeder([card()], { [TOMATO]: 99_999 }, 0, { level: 1, applied: m.journal.getLast(6) }), after);
  assert.equal(openInfo(m.market.describe(trader(6, after))).problem, 'blocked');
});

test('база без карточек сортов дополняется сама', () => {
  const db = openDatabase(':memory:');
  const journal = createJournal(db);
  createMarket(db, journal);
  db.exec('DROP INDEX market_by_item; ALTER TABLE market_lots DROP COLUMN strain');
  createMarket(db, journal);
  assert.ok(db.prepare('PRAGMA table_info(market_lots)').all().some((c) => c.name === 'strain'));
});

test('выигранное на колесе не выставить, купленную такую же вещь – можно', () => {
  const m = create();
  m.market.setTester(5, true);
  m.journal.grant(5, 'wheel:1', 0, [{ id: LAMP, type: 'light', count: 1 }]);
  assert.equal(m.market.list(trader(5, garden(0)), LAMP, 80, 'nonce-0001'), 'won');
  // Одна своя и одна выигранная: продаётся только своя
  assert.equal(m.market.list(trader(5, garden(0, { [LAMP]: 1 })), LAMP, 80, 'nonce-0002'), 'ok');
  assert.equal(m.market.list(trader(5, garden(0, { [LAMP]: 1 })), LAMP, 80, 'nonce-0003'), 'won');
});

test('запах сорта: старые карточки годятся, выдуманный запах – нет', () => {
  const now = Date.UTC(2026, 11, 31);
  const smell = (dna: object) => checkStrain(card({}, dna), now);
  assert.equal(typeof smell({}), 'object');
  // У томатов запахов нет вовсе, поэтому любой – выдумка
  assert.equal(smell({ scent: ['citrus', 'citrus'], note: ['pine', 'pine'] }), 'bad_strain');
  assert.equal(SEED_POOLS.weed.scent.length, 8);
  assert.equal(SEED_POOLS.tomato.scent.length, 0);
});
