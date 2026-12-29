import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createAds } from '../src/ads.ts';
import { createApp } from '../src/app.ts';
import { createChannelRewards } from '../src/channels.ts';
import { ATTEMPTS, createContest, judge, parseSettings } from '../src/contest.ts';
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

const WEEK = 7 * 24 * 3600 * 1000;
const NOW = Date.UTC(2026, 11, 23);
const at = (temperature: number, seconds = 90, tons = 2.5, micron = 50) => ({ temperature, seconds, tons, micron });

const setup = () => {
  const db = openDatabase(':memory:');
  createSaves(db);
  const friends = createFriends(db);
  return { db, friends, contest: createContest(db) };
};

/** Подбирает настройки по подсказкам, как это делает игрок */
const play = (contest: ReturnType<typeof createContest>, id: number, now: number) => {
  let s = at(84, 90, 2.5, 50);
  for (let i = 0; i < ATTEMPTS; i++) {
    contest.press(id, s, now);
    const last = contest.describe(id, now).attempts.at(-1)!;
    const step = 1 / (1 + i / 3);
    const moves: Record<string, () => void> = {
      cold: () => (s = { ...s, temperature: Math.round(s.temperature + 6 * step) }), hot: () => (s = { ...s, temperature: Math.round(s.temperature - 6 * step) }),
      short: () => (s = { ...s, seconds: s.seconds + 20 }), long: () => (s = { ...s, seconds: Math.max(30, s.seconds - 20) }),
      weak: () => (s = { ...s, tons: s.tons + 0.5 }), strong: () => (s = { ...s, tons: s.tons - 0.5 }),
      fine: () => (s = { ...s, micron: 75 }), coarse: () => (s = { ...s, micron: 25 }),
    };
    if (last.tip) moves[last.tip]();
  }
  return contest.describe(id, now).me!.quality;
};

test('турнир: лучшие настройки дают 100, ошибка названа, качество падает с промахом', () => {
  const spot = at(80);
  assert.deepEqual(judge(spot, spot), { quality: 100, tip: null });
  assert.equal(judge(at(70), spot).tip, 'cold');
  assert.equal(judge(at(90), spot).tip, 'hot');
  assert.equal(judge({ ...spot, seconds: 200 }, spot).tip, 'long');
  assert.equal(judge({ ...spot, tons: 0.5 }, spot).tip, 'weak');
  assert.equal(judge({ ...spot, micron: 120 }, spot).tip, 'coarse');
  assert.ok(judge(at(85), spot).quality > judge(at(95), spot).quality);
  assert.ok(judge(at(120, 240, 6, 120), at(66, 30, 0.5, 25)).quality >= 0);
});

test('турнир: неверные настройки не принимаются', () => {
  assert.ok(parseSettings(at(80)));
  for (const bad of [null, {}, at(59), at(121), at(80.5), at(80, 10), at(80, 90, 7), at(80, 90, NaN), at(80, 90, 2, 60), { ...at(80), temperature: '80' }]) {
    assert.equal(parseSettings(bad), null);
  }
});

test('турнир: попытки кончаются, повтор тех же настроек бесплатный, партии у игроков разные', () => {
  const { contest } = setup();
  for (let i = 0; i < ATTEMPTS; i++) {
    assert.ok(contest.press(1, at(70 + i), NOW));
    assert.ok(contest.press(1, at(70 + i), NOW));
  }
  assert.equal(contest.describe(1, NOW).attemptsLeft, 0);
  assert.equal(contest.press(1, at(100), NOW), false);
  assert.ok(contest.press(1, at(70), NOW));
  assert.equal(contest.describe(1, NOW).attempts.length, ATTEMPTS);
  const results = new Set(Array.from({ length: 12 }, (_, i) => (contest.press(i + 2, at(80), NOW), contest.describe(i + 2, NOW).me!.quality)));
  assert.ok(results.size > 6);
  assert.ok(!JSON.stringify(contest.describe(1, NOW)).includes('player_id'));
});

test('турнир: по подсказкам можно улучшить результат', () => {
  const { contest } = setup();
  const scores = Array.from({ length: 40 }, (_, i) => play(contest, i + 1, NOW));
  const first = Array.from({ length: 40 }, (_, i) => contest.describe(i + 1, NOW).attempts[0].quality);
  const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / list.length;
  assert.ok(mean(scores) > mean(first) + 5, `${mean(first)} → ${mean(scores)}`);
  assert.ok(new Set(scores).size > 4, 'у игроков разные результаты');
});

test('турнир: в конце недели призы получают все участники, один раз, и начинается новая', () => {
  const { db, friends, contest } = setup();
  for (const id of [1, 2, 3, 4, 5]) {
    friends.remember(id, `Игрок ${id}`);
    contest.press(id, at(80), NOW);
  }
  const table = contest.describe(1, NOW).top;
  assert.deepEqual(table.map((r) => r.quality), [...table.map((r) => r.quality)].sort((a, b) => b - a));
  assert.deepEqual(contest.describe(1, NOW).prizes, []);
  const next = NOW + WEEK;
  const prizes = [1, 2, 3, 4, 5].map((id) => contest.describe(id, next).prizes);
  assert.ok(prizes.every((p) => p.length === 1));
  assert.deepEqual(prizes.map(([p]) => p.coins).sort((a, b) => b - a), [3000, 2000, 1000, 200, 200]);
  const winner = Number(table[0].name!.split(' ')[1]);
  assert.deepEqual(prizes[winner - 1].map((p) => [p.place, p.coins]), [[1, 3000]]);
  const fresh = contest.describe(1, next);
  assert.equal(fresh.attemptsLeft, ATTEMPTS);
  assert.equal(fresh.players, 0);
  assert.equal(fresh.me, null);
  assert.equal(contest.describe(1, next + WEEK * 3).prizes.length, 1);
  // Призы не попадают в подарки друзей
  assert.deepEqual(friends.listGifts(winner), []);
  contest.press(1, at(80), next + WEEK * 8);
  contest.describe(1, next + WEEK * 9);
  assert.equal(Number(db.prepare('SELECT count(*) AS n FROM contest_attempts').get()!.n), 1);
});

test('турнир: неделя кончается в понедельник', () => {
  const { contest } = setup();
  const end = new Date(contest.describe(1, NOW).endsAt);
  assert.equal(end.toISOString(), '2026-12-28T00:00:00.000Z');
  assert.equal(contest.describe(1, end.getTime()).endsAt, end.getTime() + WEEK);
});

test('турнир через сервер: вход, скрытое имя, удаление данных', async () => {
  const { db, friends, contest } = setup();
  const reminders = createReminders(db);
  const saves = createSaves(db);
  const server = createApp({
    devMode: createDevMode(db, saves), contest, rarity: createRarity(db), journal: createJournal(db), wheel: createWheel(db, createJournal(db), createRarity(db)), market: createMarket(db, createJournal(db)), friends, reminders, saves, stats: createStats(db), fairness: createFairness(db), channelRewards: createChannelRewards(db),
    ads: createAds(db), removePlayer: (id) => createRemoval()(id), botToken: 'x:y',
  });
  // Удаление создаётся позже остальных таблиц, как в index.ts
  const createRemoval = () => {
    db.exec('CREATE TABLE IF NOT EXISTS subscribers (player_id INTEGER PRIMARY KEY) STRICT');
    return createPlayerRemoval(db);
  };
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const call = async (method: string, id: number | null, body?: unknown, path = '/api/contest') => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: id === null ? {} : { Authorization: `tma ${createInitData({ id, first_name: `Имя${id}` }, 'x:y')}` },
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  try {
    assert.equal((await call('GET', null)).status, 401);
    assert.equal((await call('DELETE', 1)).status, 405);
    assert.equal((await call('PUT', 1, { settings: at(500) })).status, 400);
    assert.equal((await call('PUT', 1, { settings: at(80), quality: 100 })).status, 200);
    await call('PUT', 2, { settings: at(80) });
    let seen = (await call('GET', 2)).body;
    assert.deepEqual(seen.top.map((r: any) => r.name).sort(), ['Имя1', 'Имя2']);
    assert.equal((await call('PUT', 1, { hidden: true })).body.isHidden, true);
    seen = (await call('GET', 2)).body;
    assert.deepEqual(seen.top.map((r: any) => r.name).filter(Boolean), ['Имя2']);
    assert.equal((await call('PUT', 1, { hidden: false })).body.isHidden, false);
    for (let i = 0; i < ATTEMPTS; i++) await call('PUT', 1, { settings: at(90 + i) });
    assert.equal((await call('PUT', 1, { settings: at(119) })).status, 403);
    assert.equal((await call('DELETE', 1, undefined, '/api/me')).status, 200);
    assert.equal((await call('GET', 2)).body.players, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    db.close();
  }
});
