import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';
import { createDevMode } from '../src/devMode.ts';
import { createFairness } from '../src/fairness.ts';
import { createChannelRewards } from '../src/channels.ts';
import { createContest } from '../src/contest.ts';
import { createFriends } from '../src/friends.ts';
import { createStats } from '../src/stats.ts';
import { createAds } from '../src/ads.ts';
import { createPlayerRemoval } from '../src/players.ts';
import { createJournal } from '../src/journal.ts';
import { createMarket } from '../src/market.ts';
import { createWheel } from '../src/wheel.ts';
import { createRarity } from '../src/rarity.ts';
import { createReminders } from '../src/reminders.ts';
import { createSaves } from '../src/saves.ts';
import { createInitData, verifyInitData } from '../src/telegram.ts';

const TOKEN = '123456:test-token';
const dir = mkdtempSync(join(tmpdir(), 'plant-server-'));
const db = openDatabase(join(dir, 'db', 'game.db'));
const reminders = createReminders(db);
const saves = createSaves(db);
const friends = createFriends(db);
const server = createApp({ devMode: createDevMode(db, saves), stats: createStats(db), contest: createContest(db), rarity: createRarity(db), journal: createJournal(db), wheel: createWheel(db, createJournal(db), createRarity(db)), market: createMarket(db, createJournal(db)), channelRewards: createChannelRewards(db), ads: createAds(db), saves, reminders, friends, fairness: createFairness(db), removePlayer: createPlayerRemoval(db), getInviteUrl: (code) => `https://t.me/bot?start=f_${code}`, botToken: TOKEN, staticDir: join(dir, 'dist'), allowedOrigins: ['https://game.example'] });
let base = '';

before(async () => {
  mkdirSync(join(dir, 'dist', 'assets'), { recursive: true });
  writeFileSync(join(dir, 'dist', 'index.html'), '<html>игра</html>');
  writeFileSync(join(dir, 'dist', 'assets', 'a.js'), 'let a');
  writeFileSync(join(dir, 'secret.txt'), 'secret');
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  db.close();
  rmSync(dir, { recursive: true });
});

const login = (id: number) => createInitData({ id, first_name: 'Анна & <Ко>' }, TOKEN);
const data = (coins: number) => ({
  game: { state: { profile: { coins, experience: 0, level: 1, totalHarvests: 0 } }, version: 3 },
  plants: { state: { plants: [] }, version: 0 },
});
const call = async (method: string, initData: string, body?: unknown) => {
  const res = await fetch(`${base}/api/save`, {
    method,
    headers: { Authorization: `tma ${initData}` },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};
const put = (id: number, baseRevision: number, coins: number, device = 'phone') =>
  call('PUT', login(id), { baseRevision, device, data: data(coins) });

test('подпись Telegram: верная проходит, чужая, изменённая и старая – нет', () => {
  const good = login(7);
  assert.deepEqual(verifyInitData(good, TOKEN), { id: 7, name: 'Анна & <Ко>' });
  assert.equal(verifyInitData(good, 'other'), null);
  assert.equal(verifyInitData(good.replace('%3A7%2C', '%3A8%2C'), TOKEN), null);
  assert.equal(verifyInitData(`${good}&extra=1`, TOKEN), null);
  assert.equal(verifyInitData('', TOKEN), null);
  assert.equal(verifyInitData(good.replace(/hash=.*/, 'hash=zz'), TOKEN), null);
  const day = 24 * 3600 * 1000;
  assert.equal(verifyInitData(good, TOKEN, Date.now() + day + 5000), null);
  assert.equal(verifyInitData(good, TOKEN, Date.now() - day), null);
});

test('без входа сохранения недоступны', async () => {
  assert.equal((await fetch(`${base}/api/save`)).status, 401);
  assert.equal((await call('GET', 'user=1&hash=0')).status, 401);
  assert.equal((await call('PUT', 'x', { baseRevision: 0 })).status, 401);
});

test('сохранение и загрузка, у каждого игрока своё', async () => {
  assert.equal((await call('GET', login(1))).body.save, null);
  assert.deepEqual((await put(1, 0, 100)).body.revision, 1);
  assert.deepEqual((await put(1, 1, 150)).body.revision, 2);
  const { save } = (await call('GET', login(1))).body;
  assert.equal(save.revision, 2);
  assert.equal(save.device, 'phone');
  assert.deepEqual(save.data, data(150));
  assert.equal((await call('GET', login(2))).body.save, null);
});

test('устаревшая запись не затирает новую', async () => {
  await put(3, 0, 1);
  await put(3, 1, 2);
  for (const stale of [0, 1, 9]) {
    const res = await put(3, stale, 999, 'laptop');
    assert.equal(res.status, 409);
    assert.equal(res.body.save.revision, 2);
    assert.deepEqual(res.body.save.data, data(2));
  }
  const results = await Promise.all([put(3, 2, 10), put(3, 2, 20), put(3, 2, 30)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
});

test('напоминания: план заменяется новой записью и отдаётся один раз', async () => {
  const plan = (baseRevision: number, list: unknown) =>
    call('PUT', login(8), { baseRevision, device: 'a', data: data(1), reminders: list });
  reminders.setEnabled(8, true);
  assert.equal((await plan(0, [{ at: 1000, count: 1 }])).status, 200);
  assert.equal((await plan(1, [{ at: 2000, count: 2 }, { at: 3000, count: 1 }, { at: 9000, count: 1 }])).status, 200);
  assert.equal((await plan(1, [{ at: 1, count: 9 }])).status, 409);
  assert.deepEqual(reminders.takeDue(1500), []);
  assert.deepEqual(reminders.takeDue(3000), [{ playerId: 8, count: 3 }]);
  assert.deepEqual(reminders.takeDue(3000), []);
  const storm = { at: 5000, count: 1, storm: 'frost' };
  assert.equal((await plan(2, [...Array(5).fill({ at: 99_000, count: 1 }), storm])).status, 200);
  assert.deepEqual(reminders.takeStorms(4000), []);
  assert.deepEqual(reminders.takeStorms(6000), [{ playerId: 8, kind: 'frost' }]);
  assert.deepEqual(reminders.takeStorms(6000), []);
  assert.equal((await plan(3, [storm])).status, 200);
  assert.deepEqual(reminders.takeStorms(9_000_000), [], 'опоздавшее предупреждение не нужно');
  assert.equal((await plan(4, [storm])).status, 200);
  assert.equal((await plan(5, [])).status, 200);
  assert.deepEqual(reminders.takeStorms(6000), [], 'новый план снимает старое предупреждение');
  for (const bad of [[storm, storm], [{ ...storm, storm: 'hail' }]]) assert.equal((await plan(6, bad)).status, 400);
  reminders.setEnabled(8, false);
  assert.deepEqual(reminders.takeDue(9000), []);
  for (const bad of [{}, [{ at: 'x', count: 1 }], [{ at: 1, count: 0 }], [null], Array(6).fill({ at: 1, count: 1 })]) {
    assert.equal((await plan(6, bad)).status, 400);
  }
});

test('друзья: приглашение, подарки обоим один раз, удаление', async () => {
  const api = async (id: number, path = '', method = 'GET') => {
    const res = await fetch(`${base}/api/friends${path}`, { method, headers: { Authorization: `tma ${createInitData({ id, first_name: `И${id}` }, TOKEN)}` } });
    return { status: res.status, body: (await res.json()) as any };
  };
  const save = (id: number, baseRevision: number, totalHarvests: number, level = 4) =>
    call('PUT', createInitData({ id, first_name: `И${id}` }, TOKEN), {
      baseRevision, device: 'a',
      data: { game: { state: { profile: { coins: 0, experience: 0, totalHarvests, level } }, version: 3 }, plants: { state: { plants: [] }, version: 0 } },
    });
  assert.equal((await fetch(`${base}/api/friends`)).status, 401);
  const mine = (await api(20)).body;
  assert.deepEqual([mine.friends, mine.gifts], [[], []]);
  assert.equal((await api(20)).body.inviteUrl, mine.inviteUrl);
  const code = mine.inviteUrl.split('f_')[1];

  assert.equal(friends.accept(20, 'И20', code).status, 'self');
  assert.equal(friends.accept(21, 'И21', 'нет').status, 'unknown');
  assert.deepEqual(friends.accept(21, 'И21', code), { status: 'friends', name: 'И20', isNew: true });
  assert.equal(friends.accept(21, 'И21', code).status, 'already');
  assert.equal(friends.accept(20, 'И20', friends.getInviteCode(21)!).status, 'already');
  assert.deepEqual((await api(20)).body.friends.map((f: any) => [f.name, f.level]), [['И21', null]]);
  assert.deepEqual((await api(21)).body.gifts.map((g: any) => [g.kind, g.coins, g.friendName]), [['welcome', 100, 'И20']]);

  await save(21, 0, 0);
  assert.deepEqual((await api(20)).body.gifts, []);
  await save(21, 1, 1);
  await save(21, 2, 2);
  const { friends: list, gifts } = (await api(20)).body;
  assert.deepEqual(gifts.map((g: any) => [g.kind, g.coins, g.friendName]), [['invite', 100, 'И21']]);
  assert.deepEqual([list[0].level, list[0].harvests], [4, 2]);
  assert.equal(JSON.stringify((await api(20)).body).includes('"21"'), false);

  // Давний игрок дружит, но подарков за него нет
  await save(22, 0, 5);
  assert.equal((friends.accept(22, 'И22', code) as any).isNew, false);
  await save(22, 1, 6, 0);
  assert.deepEqual((await api(22)).body.gifts, []);
  assert.equal((await api(20)).body.gifts.length, 1);
  assert.deepEqual((await api(20)).body.friends.map((f: any) => f.level), [4, 1]);

  // Удалить можно только своего друга, а повторное приглашение подарков не даёт
  assert.equal((await api(22, `/${list[0].id}`, 'DELETE')).status, 404);
  assert.equal((await api(20, `/${list[0].id}`, 'POST')).status, 405);
  assert.deepEqual((await api(20, `/${list[0].id}`, 'DELETE')).body.friends.map((f: any) => f.name), ['И22']);
  assert.deepEqual((await api(21)).body.friends, []);
  assert.equal((friends.accept(21, 'И21', code) as any).isNew, false);
  await save(21, 3, 9);
  assert.equal((await api(20)).body.gifts.length, 1);

  // Предел подарков и друзей
  for (let id = 100; id < 200; id++) {
    const { status } = friends.accept(id, 'x', code);
    friends.rewardInviter(id);
    assert.equal(status, id < 198 ? 'friends' : 'full');
  }
  assert.equal((await api(20)).body.gifts.length, 20);
});

test('испорченные и слишком большие данные отклоняются', async () => {
  assert.equal((await call('PUT', login(4), '{')).status, 400);
  for (const bad of [null, [], { baseRevision: -1, device: 'a', data: data(1) }, { baseRevision: 0, device: '', data: data(1) }, { baseRevision: 0, device: 'a', data: {} }, { baseRevision: 0, device: 'a', data: { ...data(1), plants: { state: {}, version: 0 } } },
    ...[-1, null, '5', 1e13].map((coins) => ({ baseRevision: 0, device: 'a', data: data(coins as number) })),
    { baseRevision: 0, device: 'a', data: { ...data(1), plants: { state: { plants: Array(201).fill({}) }, version: 0 } } }]) {
    assert.equal((await call('PUT', login(4), JSON.stringify(bad))).status, 400);
  }
  assert.equal((await call('PUT', login(4), 'x'.repeat(600 * 1024))).status, 413);
  assert.equal((await call('DELETE', login(4))).status, 405);
  assert.equal((await call('GET', login(4))).body.save, null);
});

test('слишком частые запросы ограничиваются только у этого игрока', async () => {
  let last = 0;
  for (let i = 0; i < 121; i++) last = (await call('GET', login(5))).status;
  assert.equal(last, 429);
  assert.equal((await call('GET', login(6))).status, 200);
});

test('файлы игры: страницы, ассеты, чужие файлы закрыты', async () => {
  for (const path of ['/', '/shop', '/profile?x=1']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /игра/);
  }
  assert.match((await fetch(`${base}/assets/a.js`)).headers.get('cache-control') ?? '', /immutable/);
  assert.equal((await fetch(`${base}/assets/none.js`)).status, 404);
  assert.equal((await fetch(`${base}/api/none`)).status, 404);
  // fetch сам убирает «..», поэтому путь отправляем как есть
  for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%5csecret.txt', '/%00', '/%']) {
    const status = await new Promise((done, fail) =>
      request(base, { path }, (res) => { res.resume(); done(res.statusCode); }).on('error', fail).end()
    );
    assert.equal(status, 404, path);
  }
});

test('CORS только для разрешённых сайтов', async () => {
  const ask = (origin: string) => fetch(`${base}/api/save`, { method: 'OPTIONS', headers: { Origin: origin } });
  const ok = await ask('https://game.example');
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://game.example');
  assert.equal((await ask('https://evil.example')).headers.get('access-control-allow-origin'), null);
});
