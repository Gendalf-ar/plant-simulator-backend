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
import { HELPS_PER_DAY } from '../src/helps.ts';
import { createPlayerRemoval } from '../src/players.ts';
import { createJournal } from '../src/journal.ts';
import { createMarket } from '../src/market.ts';
import { createWheel } from '../src/wheel.ts';
import { createRarity } from '../src/rarity.ts';
import { createReminders } from '../src/reminders.ts';
import { createSaves } from '../src/saves.ts';
import { TIPS_PER_DAY } from '../src/tips.ts';
import { createStats } from '../src/stats.ts';
import { createInitData } from '../src/telegram.ts';

const TOKEN = '1:test';
const HOUR = 3600 * 1000;
const db = openDatabase(':memory:');
const saves = createSaves(db);
const reminders = createReminders(db);
const friends = createFriends(db);
const parts = { stats: createStats(db), contest: createContest(db), rarity: createRarity(db), journal: createJournal(db), wheel: createWheel(db, createJournal(db), createRarity(db)), market: createMarket(db, createJournal(db)), channelRewards: createChannelRewards(db), ads: createAds(db), fairness: createFairness(db) };
const removePlayer = createPlayerRemoval(db);
const server = createApp({ devMode: createDevMode(db, saves), ...parts, saves, reminders, friends, removePlayer, botToken: TOKEN });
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

const plant = { strainId: 'tomato-de-barao', variety: 'tomato', stage: 'fruiting', progress: 41.7, health: 90, waterLevel: 30, diseases: ['aphids', '<b>'], potId: 'pot-xl', plantId: 'secret-plant' };
const save = (plants: object[], extra = {}, profile = {}) => ({
  game: { state: { profile: { coins: 777, experience: 0, level: 4, totalHarvests: 1, ...profile }, ...extra }, version: 4 },
  plants: { state: { plants }, version: 1 },
});
const api = async (id: number, method: string, path: string, body?: object) => {
  const res = await fetch(base + path, {
    method, headers: { Authorization: `tma ${createInitData({ id, first_name: `И${id}` }, TOKEN)}` }, body: body && JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};
const store = (id: number, data: object, baseRevision = 0) => api(id, 'PUT', '/save', { baseRevision, device: 'a', data });
/** Дружит игроков и возвращает номер дружбы */
const befriend = (a: number, b: number) => {
  friends.remember(a, `И${a}`);
  friends.accept(b, `И${b}`, friends.getInviteCode(a)!);
  return friends.list(a).at(-1)!.id;
};

test('сад видят только друзья, и лишнего в нём нет', async () => {
  const pair = befriend(1, 2);
  assert.equal((await api(1, 'GET', `/friends/${pair}/garden`)).status, 404); // друг ещё не играл
  await store(2, save([plant, { strainId: '../x', variety: 'tomato', stage: 'seed' }, { ...plant, strainId: 'weed-own-1', variety: 'weed' }, {}], {
    selectedEquipment: { boxId: 'box-open', lightId: '<svg>', targetPH: 6 }, decor: { left: 'gnome', evil: 'x' }, season: 'winter', day: 9,
    ownStrains: [{ id: 'weed-own-1', name: 'Мой сорт'.repeat(20), note: 'тайная заметка' }], inventory: [{ id: 'тайна' }],
  }));
  const { status, body } = await api(1, 'GET', `/friends/${pair}/garden`);
  assert.equal(status, 200);
  assert.deepEqual([body.name, body.level, body.plants.length, body.season, body.day], ['И2', 4, 2, 'winter', 9]);
  assert.deepEqual(body.plants[0], { strainId: 'tomato-de-barao', ownName: null, variety: 'tomato', stage: 'fruiting', progress: 42, health: 90, waterLevel: 30, diseases: ['aphids'], troubles: ['aphids'], advised: [], potId: 'pot-xl' });
  assert.equal(body.plants[1].ownName.length, 40);
  assert.deepEqual([body.equipment, body.decor], [{ boxId: 'box-open' }, { left: 'gnome' }]);
  assert.doesNotMatch(JSON.stringify(body), /777|тайн|secret|<b>/);

  assert.equal((await api(3, 'GET', `/friends/${pair}/garden`)).status, 404); // не друг
  assert.equal((await api(3, 'PUT', `/friends/${pair}/help`)).status, 404);
  assert.equal((await api(1, 'PUT', `/friends/${pair}/garden`)).status, 405);
  assert.equal((await api(1, 'GET', `/friends/${pair}/help`)).status, 405);
  assert.equal((await fetch(`${base}/friends/${pair}/garden`)).status, 401);
});

test('полив: монеты обоим, повторно в тот же день нельзя', async () => {
  const pair = friends.list(1)[0].id;
  await store(1, save([], {}, { level: 40 }));
  const before = saves.get(2);
  const { body } = await api(1, 'PUT', `/friends/${pair}/help`);
  assert.equal(body.result, 'helped');
  assert.deepEqual(body.helps.map((h: any) => [h.role, h.coins, h.friendName]), [['guest', 135, 'И2']]);
  assert.equal(body.helpsLeft, HELPS_PER_DAY - 1);
  assert.ok(body.friends[0].nextHelpAt > Date.now() + 19 * HOUR);
  assert.deepEqual((await api(2, 'GET', '/friends')).body.helps.map((h: any) => [h.role, h.coins, h.friendName]), [['host', 30, 'И1']]);
  assert.deepEqual(saves.get(2), before); // сохранение хозяина не тронуто
  assert.equal((await api(1, 'GET', `/friends/${pair}/garden`)).body.plants[0].waterLevel, 100);
  assert.equal((await api(1, 'PUT', `/friends/${pair}/help`)).body.result, 'wait');
  assert.equal((await api(2, 'PUT', `/friends/${pair}/help`)).body.result, 'empty'); // у первого пусто
});

test('пределы на день и через 20 часов снова можно', () => {
  const { help, getLeft, getNextAt, list } = friends.helps;
  const host = (id: number) => ({ id, level: 1, plants: 1 });
  const me = { id: 100, level: 1 };
  const now = Date.now() + 1000 * HOUR;
  for (let i = 0; i < HELPS_PER_DAY; i++) assert.equal(help(me, host(200 + i), true, now), 'helped');
  assert.equal(help(me, host(210), true, now), 'limit');
  assert.equal(getLeft(100, now), 0);
  const ids = list(100).map((h) => h.id);
  assert.equal(new Set(ids).size, HELPS_PER_DAY); // одна миллисекунда, а номера разные и растут
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
  assert.equal(getNextAt(100, 200, now + 21 * HOUR), null);
  assert.equal(help(me, host(200), true, now + 21 * HOUR), 'helped');
  for (let i = 0; i < 5; i++) assert.equal(help({ id: 300 + i, level: 1 }, host(400), true, now + 22 * HOUR), 'helped');
  assert.equal(help({ id: 310, level: 1 }, host(400), true, now + 22 * HOUR), 'full');
  // Старые записи не копятся
  help(me, host(500), true, now + 100 * 24 * HOUR);
  assert.equal(list(100).length, 1);
});

test('накрутчик поливает без монет', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const pair = befriend(50, 51);
  await store(50, save([plant], {}, { coins: 1e9 }));
  await store(51, save([plant]));
  const { body } = await api(50, 'PUT', `/friends/${pair}/help`);
  assert.equal(body.result, 'helped');
  assert.equal(body.helps[0].coins, 0);
  assert.equal(friends.helps.list(51)[0].coins, 0);
});

test('после удаления игрока помощь остаётся безымянной', async () => {
  const pair = befriend(60, 61);
  await store(60, save([plant]));
  await store(61, save([plant]));
  await api(60, 'PUT', `/friends/${pair}/help`);
  removePlayer(60);
  assert.deepEqual(friends.helps.list(60), []);
  assert.deepEqual(friends.helps.list(61).map((h) => [h.role, h.friendName, h.coins > 0]), [['host', 'Игрок', true]]);
  removePlayer(61);
  assert.equal(db.prepare('SELECT count(*) AS n FROM helps WHERE guest_id < 0 AND host_id < 0').get()!.n, 0);
});

test('подсказка друга: только о настоящей беде и один раз', async () => {
  const pair = befriend(21, 22);
  const sick = { ...plant, plantId: 'p-1', troubles: ['hot', 'aphids', 'evil', '<b>'] };
  await store(21, save([]));
  await store(22, save([{}, { ...sick, plantId: 'p-0', troubles: [], diseases: ['mites'] }, sick]));
  assert.equal(friends.list(21)[0].sick, 1);
  const garden = (await api(21, 'GET', `/friends/${pair}/garden`)).body;
  assert.deepEqual(garden.plants.map((p: any) => [p.troubles, p.advised]), [[[], []], [['hot', 'aphids'], []]]);
  const tip = (id: number, body: object) => api(id, 'PUT', `/friends/${pair}/tip`, body);
  for (const body of [{ plant: 1, trouble: 'mites' }, { plant: 1, trouble: '<b>' }, { plant: 7, trouble: 'hot' }, { plant: 'p-1', trouble: 'hot' }, {}, []]) {
    assert.equal((await tip(21, body)).body.result, 'gone');
  }
  const { body } = await tip(21, { plant: 1, trouble: 'hot' });
  assert.deepEqual([body.result, body.tipsLeft, body.tips], ['sent', TIPS_PER_DAY - 1, []]);
  assert.equal((await tip(21, { plant: 1, trouble: 'hot' })).body.result, 'already');
  const { tips } = (await api(22, 'GET', '/friends')).body;
  assert.deepEqual(tips.map((t: any) => [t.plantId, t.trouble, t.friendName]), [['p-1', 'hot', 'И21']]);
  assert.deepEqual((await api(21, 'GET', `/friends/${pair}/garden`)).body.plants[1].advised, ['hot']);
  assert.equal((await tip(23, { plant: 1, trouble: 'aphids' })).status, 404); // не друг
  assert.equal((await api(21, 'GET', `/friends/${pair}/tip`)).status, 405);
  removePlayer(21);
  assert.deepEqual(friends.tips.list(22), []);
});

test('подсказки: предел на день, старые забываются', () => {
  const { getLeft, list } = friends.tips;
  const now = Date.now() + 1000 * HOUR;
  const at = (i: number, nowMs = now) => friends.tips.send(600, 700 + i, { plantId: 'p', troubles: ['dry'] }, 'dry', nowMs);
  for (let i = 0; i < TIPS_PER_DAY; i++) assert.equal(at(i), 'sent');
  assert.deepEqual([at(9), getLeft(600, now), getLeft(600, now + 21 * HOUR)], ['limit', 0, TIPS_PER_DAY]);
  assert.equal(at(0, now + 21 * HOUR), 'already');
  assert.equal(list(700, now + 73 * HOUR).length, 0);
  assert.equal(at(0, now + 73 * HOUR), 'sent');
});
