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
import { createPlayerGardens } from '../src/playerGardens.ts';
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
const friends = createFriends(db);
const fairness = createFairness(db);
const server = createApp({
  saves, fairness, devMode: createDevMode(db, saves), playerGardens: createPlayerGardens(db), ownerId: OWNER, botToken: TOKEN,
  friends, reminders: createReminders(db), stats: createStats(db), ads: createAds(db),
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
const save = (level: number, plants: object[] = [], extra: object = {}) => ({
  game: { state: { profile: { coins: 123456, experience: 0, level, totalHarvests: 4 }, selectedEquipment: { boxId: 'box-growbox-small' }, ...extra }, version: 5 },
  plants: { state: { plants }, version: 1 },
});
const plant = (troubles: string[] = []) => ({ plantId: 'p1', strainId: 'tomato-cherry', variety: 'tomato', stage: 'flowering', progress: 50, health: 80, waterLevel: 30, troubles });
const ADMIN = '/admin/gardens';

test('владелец видит всех игроков и может открыть сад', async () => {
  for (const id of [8, 90000001]) friends.remember(id, `Игрок ${id % 100}`);
  saves.put(8, 0, 'phone', save(3, [plant(['dry']), plant()], { climate: { temperature: 24.34, humidity: 1e9, co2: '<b>' } }) as any, 1000);
  saves.put(90000001, 0, 'phone', save(12) as any, 2000);
  const { status, body } = await api(OWNER, 'GET', ADMIN);
  assert.equal(status, 200);
  assert.deepEqual(body.players.map(({ key, ...rest }: any) => rest), [
    { name: 'Игрок 1', level: 12, harvests: 4, plants: 0, sick: 0, savedAt: 2000 },
    { name: 'Игрок 8', level: 3, harvests: 4, plants: 2, sick: 1, savedAt: 1000 },
  ]);
  // Номер в Telegram, код приглашения и монеты наружу не выходят
  const garden = await api(OWNER, 'GET', `${ADMIN}/${body.players[1].key}`);
  assert.equal(garden.status, 200);
  assert.equal(garden.body.plants.length, 2);
  assert.equal(garden.body.equipment.boxId, 'box-growbox-small');
  assert.deepEqual(garden.body.climate, { temperature: 24.3, humidity: 100 });
  const sent = JSON.stringify([body, garden.body]);
  for (const secret of ['90000001', '123456', friends.getInviteCode(8)!, 'plantId']) assert.ok(!sent.includes(secret), secret);
});

test('остальным страницы нет, и изменить через неё ничего нельзя', async () => {
  const { body } = await api(OWNER, 'GET', ADMIN);
  const path = `${ADMIN}/${body.players[0].key}`;
  for (const url of [ADMIN, path]) {
    assert.equal((await api(8, 'GET', url)).status, 404);
    assert.equal((await fetch(`${base}/api${url}`)).status, 401);
    for (const method of ['PUT', 'DELETE', 'POST']) assert.equal((await api(OWNER, method, url, {})).status, 405);
  }
  for (const key of ['0'.repeat(24), '8', `${body.players[0].key}/help`, friends.getInviteCode(8)]) assert.equal((await api(OWNER, 'GET', `${ADMIN}/${key}`)).status, 404);
  // Дружбы из-за просмотра не появляются, сохранения не меняются
  assert.equal(friends.list(8).length, 0);
  assert.equal(friends.list(OWNER).length, 0);
  assert.equal(saves.get(8)!.revision, 1);
});

test('вместо пробного сада виден настоящий, удалённый игрок пропадает', async () => {
  db.prepare('INSERT INTO dev_saves VALUES (?, ?)').run(8, JSON.stringify(save(3, [plant()])));
  saves.put(8, 1, 'phone', save(25, [], { betaMode: true }) as any, 3000);
  const row = (await api(OWNER, 'GET', ADMIN)).body.players.find((p: any) => p.name === 'Игрок 8');
  assert.equal(row.level, 3);
  const garden = (await api(OWNER, 'GET', `${ADMIN}/${row.key}`)).body;
  assert.equal(garden.level, 3);
  assert.equal(garden.plants.length, 1);
  createPlayerRemoval(db)(8);
  assert.equal((await api(OWNER, 'GET', ADMIN)).body.players.length, 1);
  assert.equal((await api(OWNER, 'GET', `${ADMIN}/${row.key}`)).status, 404);
});
