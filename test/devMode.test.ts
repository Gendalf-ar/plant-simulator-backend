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
import { createPlayerRemoval } from '../src/players.ts';
import { createJournal } from '../src/journal.ts';
import { createMarket } from '../src/market.ts';
import { createWheel } from '../src/wheel.ts';
import { createRarity } from '../src/rarity.ts';
import { createReminders } from '../src/reminders.ts';
import { createSaves } from '../src/saves.ts';
import { createStats } from '../src/stats.ts';
import { createInitData } from '../src/telegram.ts';

const TOKEN = '1:test';
const OWNER = 7;
const db = openDatabase(':memory:');
const saves = createSaves(db);
const fairness = createFairness(db);
const server = createApp({
  saves, fairness, devMode: createDevMode(db, saves), ownerId: OWNER, botToken: TOKEN,
  friends: createFriends(db), reminders: createReminders(db), stats: createStats(db), ads: createAds(db),
  contest: createContest(db), rarity: createRarity(db), journal: createJournal(db), wheel: createWheel(db, createJournal(db), createRarity(db)), market: createMarket(db, createJournal(db)), channelRewards: createChannelRewards(db), removePlayer: createPlayerRemoval(db),
});
let base = '';
before(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  db.close();
});

const api = async (id: number, method: string, path: string, body?: object) => {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { Authorization: `tma ${createInitData({ id, first_name: 'И' }, TOKEN)}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};
const save = (coins: number, devMode?: boolean, totalHarvests = 0) => ({
  game: { state: { profile: { coins, experience: 0, level: 1, totalHarvests }, devMode }, version: 5 },
  plants: { state: { plants: [] }, version: 1 },
});
const put = (id: number, baseRevision: number, data: object) => api(id, 'PUT', '/save', { baseRevision, device: 'phone', data });

test('другому игроку режим недоступен, отметка в сохранении не помогает', async (t) => {
  t.mock.method(console, 'warn', () => {});
  await put(8, 0, save(500));
  assert.equal((await api(8, 'PUT', '/admin/dev')).status, 404);
  assert.equal((await api(8, 'DELETE', '/admin/dev')).status, 404);
  assert.equal((await put(8, 1, save(1e9, true))).status, 422);
});

test('владелец: монеты без предела, а при выключении обычный сад возвращается', async (t) => {
  t.mock.method(console, 'warn', () => {});
  assert.equal((await api(OWNER, 'PUT', '/admin/dev')).status, 409);
  await put(OWNER, 0, save(700));
  // Пока режим выключен, для владельца правила те же
  assert.equal((await put(OWNER, 1, save(1e9, true))).status, 422);

  assert.equal((await api(OWNER, 'PUT', '/admin/dev')).status, 200);
  assert.equal((await put(OWNER, 1, save(1e9, true, 5000))).status, 200);
  assert.equal((await api(OWNER, 'PUT', '/admin/dev')).status, 200);
  assert.equal((await put(OWNER, 2, save(1e9, true, 9000))).status, 200);
  assert.equal(fairness.isFair(OWNER), true);

  const { status, body } = await api(OWNER, 'DELETE', '/admin/dev');
  assert.equal(status, 200);
  assert.equal(body.save.data.game.state.profile.coins, 700);
  assert.equal(body.save.revision, 4);
  assert.notEqual(body.save.device, 'phone');
  assert.equal((await put(OWNER, 4, save(1e9, true))).status, 422);
  assert.equal((await put(OWNER, 4, save(750))).status, 200);
  assert.equal((await api(OWNER, 'DELETE', '/admin/dev')).status, 409);
});

test('удаление данных стирает и отложенный сад', async () => {
  await api(OWNER, 'PUT', '/admin/dev');
  await api(OWNER, 'DELETE', '/me');
  assert.equal(db.prepare('SELECT count(*) AS n FROM dev_saves').get()!.n, 0);
});

const TESTER = 20;
const makeCode = async (uses: number): Promise<string> => {
  const { body } = await api(OWNER, 'PUT', '/admin/codes', { itemId: 'beta', tokens: 0, uses, note: 'тест' });
  return body.codes[0].code;
};
const betaSave = (coins: number, level: number, harvests = 0) => {
  const data = save(coins, undefined, harvests);
  Object.assign(data.game.state, { betaMode: true });
  Object.assign(data.game.state.profile, { level, experience: 1e6 });
  return data;
};

test('бета-режим: только по коду, обычный сад возвращается', async (t) => {
  t.mock.method(console, 'warn', () => {});
  await put(TESTER, 0, save(300));
  assert.equal((await api(TESTER, 'PUT', '/beta')).status, 404);
  assert.equal((await put(TESTER, 1, betaSave(1e7, 25))).status, 422);

  const code = await makeCode(2);
  const answer = (await api(TESTER, 'PUT', '/rarity', { code })).body;
  assert.deepEqual(answer.code, { result: 'ok', itemId: 'beta' });
  assert.deepEqual(answer.deliveries, []);
  assert.equal((await api(TESTER, 'PUT', '/rarity', { code })).body.code.result, 'owned');
  assert.equal((await api(TESTER, 'GET', '/save')).body.isTester, true);
  assert.equal((await api(TESTER, 'PUT', '/admin/dev')).status, 404, 'режим разработчика не открылся');

  assert.equal((await api(TESTER, 'PUT', '/beta')).status, 200);
  assert.equal((await put(TESTER, 1, betaSave(1e7, 25, 900))).status, 200);
  assert.equal(fairness.isFair(TESTER), true);

  // Рейтинг и статистика пробного сада не видят
  const press = { settings: { temperature: 90, seconds: 100, tons: 2, micron: 75 } };
  assert.equal((await api(TESTER, 'PUT', '/contest', press)).status, 403);
  assert.equal((await api(TESTER, 'GET', '/contest')).body.players, 0);
  assert.equal(db.prepare("SELECT max(json_extract(data, '$.game.state.profile.coins')) AS n FROM real_saves WHERE player_id = ?").get(TESTER)!.n, 300);
  assert.equal(db.prepare('SELECT harvests FROM visits WHERE player_id = ?').get(TESTER)!.harvests, 0);

  // Пробные миллионы нельзя выдать за обычные
  assert.equal((await put(TESTER, 2, save(1e7))).status, 422);

  const { status, body } = await api(TESTER, 'DELETE', '/beta');
  assert.equal(status, 200);
  assert.equal(body.save.data.game.state.profile.coins, 300);
  assert.equal((await put(TESTER, body.save.revision, betaSave(1e7, 25))).status, 422);
  assert.equal((await put(TESTER, body.save.revision, save(310))).status, 200);
  assert.equal((await api(TESTER, 'PUT', '/contest', press)).status, 200);
});

test('после удаления кода из пробного сада можно выйти, но не войти снова', async (t) => {
  t.mock.method(console, 'warn', () => {});
  await put(21, 0, save(100));
  const code = await makeCode(1);
  await api(21, 'PUT', '/rarity', { code });
  await api(21, 'PUT', '/beta');
  await put(21, 1, betaSave(1e7, 25));
  const { codes } = (await api(OWNER, 'GET', '/admin/codes')).body;
  await api(OWNER, 'DELETE', `/admin/codes/${codes[0].id}`);
  assert.equal((await api(21, 'DELETE', '/beta')).body.save.data.game.state.profile.coins, 100);
  assert.equal((await api(21, 'PUT', '/beta')).status, 404);
});

test('друг видит настоящий уровень бета-тестера', async (t) => {
  t.mock.method(console, 'warn', () => {});
  await api(TESTER, 'PUT', '/beta');
  const { revision } = (await api(TESTER, 'GET', '/save')).body.save;
  await put(TESTER, revision, betaSave(1e7, 25));
  db.prepare('INSERT INTO friendships (inviter_id, friend_id, gift_pending) VALUES (?, ?, 0)').run(8, TESTER);
  assert.equal((await api(8, 'GET', '/friends')).body.friends[0].level, 1);
});
