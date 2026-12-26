import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';
import { createFairness } from '../src/fairness.ts';
import { createChannelRewards } from '../src/channels.ts';
import { createContest } from '../src/contest.ts';
import { createFriends } from '../src/friends.ts';
import { createStats } from '../src/stats.ts';
import { createAds } from '../src/ads.ts';
import { createPlayerRemoval } from '../src/players.ts';
import { createReminders } from '../src/reminders.ts';
import { createSaves } from '../src/saves.ts';
import { createInitData } from '../src/telegram.ts';

const TOKEN = '1:test';
const HOUR = 3600 * 1000;
const db = openDatabase(':memory:');
const saves = createSaves(db);
const reminders = createReminders(db);
const friends = createFriends(db);
const fairness = createFairness(db);
const server = createApp({ stats: createStats(db), contest: createContest(db), channelRewards: createChannelRewards(db), ads: createAds(db), saves, reminders, friends, fairness, removePlayer: createPlayerRemoval(db), botToken: TOKEN });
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

const save = (totalHarvests: number, coins = 0, experience = 0) => ({
  game: { state: { profile: { coins, experience, level: 1, totalHarvests } }, version: 3 },
  plants: { state: { plants: [] }, version: 0 },
});
const api = async (id: number, method: string, path: string, body?: object) => {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `tma ${createInitData({ id, first_name: `И${id}` }, TOKEN)}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};
const put = (id: number, baseRevision: number, data: object) => api(id, 'PUT', '/api/save', { baseRevision, device: 'a', data });

test('честный прогресс не вызывает подозрений', () => {
  assert.equal(fairness.check(1, save(900, 400_000, 90_000), 0), true); // играл в браузере до появления сервера
  assert.equal(fairness.check(1, save(950, 600_000, 95_000), 1000), true); // собрал всё сразу
  assert.equal(fairness.check(1, save(950 + 400 * 24, 5_000_000, 500_000), 24 * HOUR), true); // день без перерыва
  assert.equal(fairness.check(1, save(100), 25 * HOUR), true); // выбрал сад с другого устройства
});

test('невозможный прогресс замечен, и отметка остаётся', () => {
  fairness.check(2, save(0), 0);
  assert.equal(fairness.check(2, save(900), HOUR), false);
  assert.equal(fairness.check(2, save(0), 2 * HOUR), false);
  assert.equal(fairness.check(3, save(0, 1e9), 0), false);
  assert.equal(fairness.check(4, save(0, 0, 1e6), 0), false);
  // Много мелких записей подряд тоже видно
  fairness.check(5, save(0), 0);
  assert.equal([50, 100, 150].every((n) => fairness.check(5, save(n), n)), false);
});

test('сохранение нарушителя цело, но подарка пригласившему нет', async (t) => {
  t.mock.method(console, 'warn', () => {});
  await api(30, 'GET', '/api/friends');
  const code = friends.getInviteCode(30)!;
  friends.accept(31, 'И31', code);
  friends.accept(32, 'И32', code);
  assert.equal((await put(31, 0, save(1, 1e9))).status, 200);
  assert.equal(saves.get(31)!.data.game.state.profile.coins, 1e9);
  assert.equal(friends.listGifts(30).length, 0);
  await put(32, 0, save(1));
  assert.equal(friends.listGifts(30).length, 1);
});

test('игрок удаляет все свои данные', async () => {
  const code = friends.getInviteCode(30)!;
  reminders.setEnabled(32, true);
  reminders.plan(32, [{ at: 1, count: 1 }]);
  assert.equal((await fetch(`${base}/api/me`, { method: 'DELETE' })).status, 401);
  assert.equal((await api(32, 'GET', '/api/me')).status, 405);
  assert.equal((await api(32, 'DELETE', '/api/me')).status, 200);

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  for (const { name } of tables) {
    const rows = JSON.stringify(db.prepare(`SELECT * FROM ${name}`).all());
    assert.doesNotMatch(rows, /:32[,}]|И32/, String(name));
  }
  assert.ok(saves.get(31));
  // Подарок у пригласившего остался и не выдаётся сверх предела повторными удалениями
  assert.deepEqual(friends.listGifts(30).map((g) => [g.coins, g.friendName]), [[100, 'Игрок']]);
  for (let i = 0; i < 25; i++) {
    friends.accept(32, 'И32', code);
    friends.rewardInviter(32);
    createPlayerRemoval(db)(32);
  }
  assert.equal(friends.listGifts(30).length, 20);
});

test('защитные заголовки есть у всех ответов', async () => {
  for (const path of ['/api/health', '/api/save', '/none']) {
    const { headers } = await fetch(base + path);
    assert.match(headers.get('content-security-policy') ?? '', /default-src 'self'.*frame-ancestors 'self' https:\/\/web\.telegram\.org/);
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    assert.equal(headers.get('referrer-policy'), 'no-referrer');
  }
});

test('поток запросов с одного адреса ограничен, остальные не страдают', async () => {
  const ask = async (address: string) => {
    const res = await fetch(`${base}/api/save`, { headers: { 'X-Forwarded-For': address } });
    await res.arrayBuffer();
    return res.status;
  };
  let last = 0;
  for (let i = 0; i < 31; i++) last = (await Promise.all(Array.from({ length: 100 }, (_, n) => ask(`${n}.1.1.1, 9.9.9.9`)))).at(-1)!;
  assert.equal(last, 429);
  assert.equal(await ask('8.8.8.8'), 401);
  assert.equal((await fetch(`${base}/api/health`, { headers: { 'X-Forwarded-For': '9.9.9.9' } })).status, 200);
});
