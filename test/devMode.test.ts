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
  contest: createContest(db), rarity: createRarity(db), journal: createJournal(db), market: createMarket(db, createJournal(db)), channelRewards: createChannelRewards(db), removePlayer: createPlayerRemoval(db),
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
