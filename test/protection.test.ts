import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/database.ts';
import { createDevMode } from '../src/devMode.ts';
import { createFairness, getLevel } from '../src/fairness.ts';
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
import { createInitData } from '../src/telegram.ts';

const TOKEN = '1:test';
const HOUR = 3600 * 1000;
const db = openDatabase(':memory:');
const saves = createSaves(db);
const reminders = createReminders(db);
const friends = createFriends(db);
const fairness = createFairness(db);
const server = createApp({ devMode: createDevMode(db, saves), stats: createStats(db), contest: createContest(db), rarity: createRarity(db), journal: createJournal(db), wheel: createWheel(db, createJournal(db), createRarity(db)), market: createMarket(db, createJournal(db)), channelRewards: createChannelRewards(db), ads: createAds(db), saves, reminders, friends, fairness, removePlayer: createPlayerRemoval(db), botToken: TOKEN });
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

/** Записи одного игрока подряд, как их видит сервер: отказ оставляет прошлую */
const playing = (id: number) => {
  let last: any = null;
  return (data: any, nowMs: number) => {
    const verdict = fairness.check(id, data, last, nowMs);
    if (verdict !== 'refused') last = data;
    return verdict;
  };
};
const START = { harvests: 0, coins: 500, exp: 0 };
const of = (version: number, { harvests, coins, exp }: typeof START) => {
  const data = save(harvests, coins, exp);
  data.game.version = version;
  return data;
};

test('честный прогресс не вызывает подозрений', () => {
  const write = playing(1);
  assert.equal(write(of(5, START), 0), 'fair');
  assert.equal(write(of(5, { harvests: 9, coins: 9000, exp: 700 }), 3 * HOUR), 'fair');
  assert.equal(write(of(5, { harvests: 30, coins: 60_000, exp: 4000 }), 24 * HOUR), 'fair');
  // Месяц без связи с сервером
  assert.equal(write(of(5, { harvests: 1500, coins: 900_000, exp: 40_000 }), 31 * 24 * HOUR), 'fair');
  // Взял сад с другого устройства, потом вернул прежний
  assert.equal(write(of(5, START), 31 * 24 * HOUR), 'fair');
  assert.equal(write(of(5, { harvests: 1500, coins: 900_000, exp: 40_000 }), 32 * 24 * HOUR), 'fair');
  // Купил бокс и продал его за половину
  assert.equal(write(of(5, { harvests: 1500, coins: 100_000, exp: 40_000 }), 32 * 24 * HOUR), 'fair');
  assert.equal(write(of(5, { harvests: 1500, coins: 500_000, exp: 40_000 }), 32 * 24 * HOUR), 'fair');
});

test('пересчёт опыта в новой версии игры не считается накруткой', () => {
  const write = playing(6);
  write(of(4, START), 0);
  for (let day = 1; day <= 8; day++) assert.equal(write(of(4, { harvests: day * 80, coins: day * 60_000, exp: day * 3700 }), day * 24 * HOUR), 'fair');
  const oldLevel = getLevel(4, 8 * 3700);
  let exp = 0;
  while (getLevel(5, exp) < oldLevel) exp += 100;
  assert.equal(write(of(5, { harvests: 640, coins: 480_000, exp }), 8 * 24 * HOUR), 'fair');
  assert.equal(write(of(5, { harvests: 640, coins: 480_000, exp: exp * 6 }), 8 * 24 * HOUR), 'refused');
});

test('невозможный прогресс не записывается', () => {
  const write = playing(2);
  write(of(5, START), 0);
  assert.equal(write(of(5, { ...START, coins: 1e9 }), HOUR), 'refused');
  assert.equal(write(of(5, { ...START, coins: 200_000 }), HOUR), 'refused');
  assert.equal(fairness.isFair(2), true); // мало ли что, двух отказов для отметки недостаточно
  assert.equal(write(of(5, { ...START, exp: 1e6 }), HOUR), 'refused');
  assert.equal(fairness.isFair(2), false);
  // Отказ не мешает играть дальше честно
  assert.equal(write(of(5, { harvests: 3, coins: 900, exp: 60 }), HOUR), 'suspicious');
});

test('мелкими записями предел не обойти', () => {
  const write = playing(5);
  write(of(5, START), 0);
  const verdicts = Array.from({ length: 200 }, (_, i) => write(of(5, { harvests: i, coins: 500 + i * 5000, exp: 0 }), i * 1000));
  assert.ok(verdicts.includes('refused'));
});

test('новичка с невозможным прогрессом сервер отмечает, но сад ему оставляет', () => {
  assert.equal(fairness.check(3, save(0, 1e9), null, 0), 'suspicious');
  assert.equal(fairness.check(4, save(0, 0, 1e6), null, 0), 'suspicious');
  assert.equal(fairness.check(7, save(900), null, 0), 'suspicious');
  assert.equal(fairness.countCheaters(), 5);
});

test('сервер возвращает последнее честное сохранение, время и не верит уровню', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const first = of(5, START);
  first.game.state.profile.level = 25;
  const { body } = await put(40, 0, first);
  assert.ok(Math.abs(body.now - Date.now()) < 5000);
  assert.equal(saves.get(40)!.data.game.state.profile.level, 1);
  const refused = await put(40, 1, of(5, { ...START, coins: 1e9 }));
  assert.equal(refused.status, 422);
  assert.equal(refused.body.save.data.game.state.profile.coins, 500);
  assert.equal(saves.get(40)!.revision, 1);
  // Старая версия игры не затирает новую
  assert.equal((await put(40, 1, of(4, START))).status, 409);
  assert.equal((await put(40, 1, of(5, { ...START, coins: 700 }))).status, 200);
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
