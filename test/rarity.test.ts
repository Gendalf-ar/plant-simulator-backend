import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createAds } from '../src/ads.ts';
import { createApp } from '../src/app.ts';
import { createChannelRewards } from '../src/channels.ts';
import { createContest, weekOf } from '../src/contest.ts';
import { openDatabase } from '../src/database.ts';
import { createDevMode } from '../src/devMode.ts';
import { createFairness } from '../src/fairness.ts';
import { createFriends } from '../src/friends.ts';
import { createPlayerRemoval } from '../src/players.ts';
import { createJournal } from '../src/journal.ts';
import { createMarket } from '../src/market.ts';
import { createWheel } from '../src/wheel.ts';
import { createRarity, parseCode, RARITY_SETS } from '../src/rarity.ts';
import { createReminders } from '../src/reminders.ts';
import { createSaves } from '../src/saves.ts';
import type { SaveData } from '../src/saves.ts';
import { createStats } from '../src/stats.ts';
import { createInitData } from '../src/telegram.ts';

const TOKEN = '1:test';
const OWNER = 99;
const WEEK = 7 * 24 * 3600 * 1000;
const db = openDatabase(':memory:');
const saves = createSaves(db);
const friends = createFriends(db);
const reminders = createReminders(db);
const rarity = createRarity(db);
const parts = { stats: createStats(db), contest: createContest(db), channelRewards: createChannelRewards(db), ads: createAds(db), fairness: createFairness(db) };
const server = createApp({ devMode: createDevMode(db, saves), ...parts, rarity, journal: createJournal(db), wheel: createWheel(db, createJournal(db), createRarity(db)), market: createMarket(db, createJournal(db)), saves, reminders, friends, ownerId: OWNER, removePlayer: createPlayerRemoval(db), botToken: TOKEN });
let base = '';
before(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  db.close();
});

const save = (activity?: object): SaveData => ({
  game: { state: { profile: { coins: 100, experience: 0, level: 1, totalHarvests: 1 }, activity } as SaveData['game']['state'], version: 5 },
  plants: { state: { plants: [] }, version: 1 },
});
const api = async (id: number, method: string, path: string, body?: object) => {
  const res = await fetch(base + path, {
    method, headers: { Authorization: `tma ${createInitData({ id, first_name: `И${id}` }, TOKEN)}` }, body: body && JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};
const stock = () => rarity.describe(0).stock;
const giveTokens = (id: number, tokens: number) => {
  rarity.createCode({ itemId: null, tokens, uses: 1, note: '' });
  assert.equal(rarity.useCode(id, rarity.listCodes().codes[0].code).result, 'ok');
};

test('жетоны за узнанные сорта: два в неделю, остальное ждёт', () => {
  const now = Date.UTC(2027, 1, 3);
  const award = (recognized: unknown, at = now) => {
    rarity.awardSave(77, save({ orders: 0, eventWeeks: [], recognized }), at);
    return rarity.describe(77, at).tokens;
  };
  const isShown = () => rarity.describe(77, now).week.some((w) => w.source === 'recognized');
  for (const bad of ['5', -1, 1.5, NaN, null, undefined, Infinity]) assert.equal(award(bad), 0);
  assert.equal(isShown(), false); // прошлая версия игры такого источника не знает
  assert.equal(award(1), 1);
  assert.equal(award(1), 1);
  assert.equal(isShown(), true);
  assert.equal(award(9), 2);
  assert.equal(award(3, now + WEEK), 3);
  assert.equal(award(1e9, now + 2 * WEEK), 5);
});

test('жетоны за заказы и события даются один раз и не больше недельного предела', () => {
  const now = Date.UTC(2027, 1, 3);
  const week = weekOf(now);
  const award = (activity: object, at = now) => {
    rarity.awardSave(1, save(activity), at);
    return rarity.describe(1, at).tokens;
  };
  assert.equal(award({ orders: 2, eventWeeks: [] }), 0);
  assert.equal(award({ orders: 3, eventWeeks: [] }), 1);
  assert.equal(award({ orders: 3, eventWeeks: [] }), 1);
  assert.equal(award({ orders: 15, eventWeeks: [week] }), 7); // три жетона за заказы и четыре за приз
  assert.equal(award({ orders: 15, eventWeeks: [week, week - 1, week + 1, 5] }), 7);
  // Лишние заказы и приз дождались следующей недели
  assert.equal(award({ orders: 15, eventWeeks: [week, week - 1] }, now + WEEK), 13);
  assert.equal(award({ orders: 1e9, eventWeeks: [week + 30] }, now + 2 * WEEK), 16);
  const { week: sources } = rarity.describe(1, now + 2 * WEEK);
  assert.deepEqual(sources.find((s) => s.source === 'orders'), { source: 'orders', earned: 3, max: 3 });
  for (const bad of [{ orders: '9', eventWeeks: 'x' }, { orders: -3 }, { orders: NaN, eventWeeks: [null, 'a', 1.5] }, undefined]) {
    rarity.awardSave(2, save(bad), now);
  }
  assert.ok(rarity.describe(2, now).tokens <= 3);
});

test('турнир и помощь друзьям', () => {
  const now = Date.UTC(2027, 2, 3);
  for (let i = 0; i < 7; i++) {
    rarity.awardContest(3, now);
    rarity.awardHelp(3, now);
  }
  assert.equal(rarity.describe(3, now).tokens, 6);
  rarity.awardHelp(3, now + WEEK);
  assert.equal(rarity.describe(3, now + WEEK).tokens, 7);
});

test('покупка: цена, повтор запроса, одна вещь в одни руки', async () => {
  const [gear, seeds] = [stock().find((i) => i.kind === 'equipment')!, stock().find((i) => i.kind === 'seeds')!];
  assert.equal((await api(4, 'PUT', '/rarity', { itemId: seeds.id, nonce: 'nonce-000' })).status, 403); // жетонов нет
  giveTokens(4, 50);
  giveTokens(4, 50);
  const first = await api(4, 'PUT', '/rarity', { itemId: gear.id, nonce: 'nonce-001' });
  assert.equal(first.body.tokens, 100 - gear.price);
  assert.deepEqual(first.body.deliveries.map((d: any) => [d.itemId, d.kind, d.count]), [[gear.id, 'equipment', gear.count]]);
  assert.equal((await api(4, 'PUT', '/rarity', { itemId: gear.id, nonce: 'nonce-001' })).body.tokens, 100 - gear.price);
  assert.equal((await api(4, 'PUT', '/rarity', { itemId: gear.id, nonce: 'nonce-002' })).status, 403);
  await api(4, 'PUT', '/rarity', { itemId: seeds.id, nonce: 'nonce-003' });
  const last = await api(4, 'PUT', '/rarity', { itemId: seeds.id, nonce: 'nonce-004' });
  assert.equal(last.body.tokens, 100 - gear.price - 2 * seeds.price);
  const hidden = RARITY_SETS.flat().find((i) => !stock().some((s) => s.id === i.id))!;
  for (const body of [{ itemId: hidden.id, nonce: 'nonce-005' }, { itemId: seeds.id }, { itemId: seeds.id, nonce: 'x' }, { itemId: 'coins', nonce: 'nonce-006' }]) {
    assert.equal((await api(4, 'PUT', '/rarity', body)).status, 403);
  }
});

test('наборы меняются раз в месяц и возвращаются', () => {
  const ids = (month: number) => rarity.describe(0, Date.UTC(2027, month, 15)).stock.map((i) => i.id).join();
  assert.equal(new Set([ids(0), ids(1), ids(2)]).size, 3);
  assert.equal(ids(0), ids(3));
  assert.equal(rarity.describe(0, Date.UTC(2026, 11, 28)).endsAt, Date.UTC(2027, 0, 1));
  const all = RARITY_SETS.flat().map((i) => i.id);
  assert.equal(new Set(all).size, all.length);
});

test('коды: один раз на игрока, предел игроков, перебор', async () => {
  assert.equal((await api(5, 'GET', '/admin/codes')).status, 404);
  assert.equal((await api(5, 'PUT', '/admin/codes', { tokens: 50 })).status, 404);
  const made = await api(OWNER, 'PUT', '/admin/codes', { itemId: 'can-copper', uses: 2, note: ' Маше за идею ' });
  const [{ code, note, id }] = made.body.codes;
  assert.match(code, /^[2-9A-HJ-NP-Z]{8}$/);
  assert.equal(note, 'Маше за идею');
  const typed = ` ${code.slice(0, 4).toLowerCase()}-${code.slice(4)} `;
  const used = await api(5, 'PUT', '/rarity', { code: typed });
  assert.deepEqual(used.body.code, { result: 'ok', itemId: 'can-copper' });
  assert.equal(used.body.deliveries[0].itemId, 'can-copper');
  assert.equal((await api(5, 'PUT', '/rarity', { code })).body.code.result, 'used');
  await api(OWNER, 'PUT', '/admin/codes', { itemId: 'can-copper' });
  const second = rarity.listCodes().codes[0];
  assert.equal(rarity.useCode(5, second.code).result, 'owned'); // такая вещь уже есть, код цел
  assert.equal(rarity.listCodes().codes[0].used, 0);
  assert.equal(rarity.useCode(6, code).result, 'ok');
  assert.equal(rarity.useCode(7, code).result, 'used');
  const now = Date.now();
  for (let i = 0; i < 10; i++) assert.equal(rarity.useCode(8, `WRONG${i}`, now).result, 'unknown');
  assert.equal(rarity.useCode(8, second.code, now).result, 'wait');
  assert.equal(rarity.useCode(8, second.code, now + 3601_000).result, 'ok');
  for (const odd of [null, {}, [], 5]) assert.equal(rarity.useCode(9, odd).result, 'unknown');
  assert.equal((await api(OWNER, 'DELETE', `/admin/codes/${id}`)).body.codes.some((c: any) => c.id === id), false);
  assert.equal(rarity.describe(5).deliveries.length, 1);
});

test('проверка полей кода', () => {
  assert.ok(parseCode({ tokens: 10 }) && parseCode({ itemId: 'can-copper', uses: 100 }));
  for (const bad of [null, {}, { tokens: 0 }, { tokens: 51 }, { tokens: 1.5 }, { itemId: 'x' }, { itemId: 'can-copper', tokens: 5 }, { tokens: 5, uses: 0 }, { tokens: 5, uses: 101 }, { tokens: 5, note: 'я'.repeat(101) }]) {
    assert.equal(parseCode(bad), null);
  }
});

test('жетоны приходят из игры: сохранение и турнир', async () => {
  const week = weekOf(Date.now());
  assert.equal((await api(10, 'PUT', '/save', { baseRevision: 0, device: 'a', data: save({ orders: 6, eventWeeks: [week] }) })).status, 200);
  assert.equal((await api(10, 'GET', '/rarity')).body.tokens, 6);
  const settings = { temperature: 90, seconds: 90, tons: 2, micron: 75 };
  assert.equal((await api(10, 'PUT', '/contest', { settings })).status, 200);
  assert.equal((await api(10, 'GET', '/rarity')).body.tokens, 9);
  // Без сада жетонов нет: иначе их собирали бы пустыми аккаунтами
  await api(11, 'PUT', '/contest', { settings });
  assert.equal((await api(11, 'GET', '/rarity')).body.tokens, 0);
  assert.equal((await api(10, 'DELETE', '/me')).status, 200);
  assert.deepEqual([(await api(10, 'GET', '/rarity')).body.tokens, (await api(10, 'GET', '/rarity')).body.deliveries], [0, []]);
});
