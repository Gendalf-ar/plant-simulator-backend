import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createAds, parseAd, parseSchedule } from '../src/ads.ts';
import { createApp } from '../src/app.ts';
import { createChannelRewards } from '../src/channels.ts';
import { openDatabase } from '../src/database.ts';
import { createDevMode } from '../src/devMode.ts';
import { createFairness } from '../src/fairness.ts';
import { createContest } from '../src/contest.ts';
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
const PNG = `data:image/png;base64,${Buffer.from('89504e470d0a1a0a0000', 'hex').toString('base64')}`;
const ad = { title: 'Прессы', text: 'Скидка 10%', button: 'В магазин', url: 'https://shop.example/', position: 'bottom', legal: '', active: true, until: null };

const db = openDatabase(':memory:');
const ads = createAds(db);
const start = (ownerId?: number) => {
  const saves = createSaves(db);
  const [friends, reminders, fairness, stats] = [createFriends(db), createReminders(db), createFairness(db), createStats(db)];
  return createApp({
    devMode: createDevMode(db, saves), saves, friends, reminders, fairness, stats, ads, ownerId, contest: createContest(db), rarity: createRarity(db), journal: createJournal(db), wheel: createWheel(db, createJournal(db), createRarity(db)), market: createMarket(db, createJournal(db)), channelRewards: createChannelRewards(db),
    removePlayer: createPlayerRemoval(db), botToken: TOKEN,
  });
};
const servers = [start(OWNER), start()];
const bases: string[] = [];

before(async () => {
  for (const server of servers) {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    bases.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  }
});
after(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  db.close();
});

const api = async (id: number, method: string, path: string, body?: object, base = bases[0]) => {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `tma ${createInitData({ id, first_name: 'И' }, TOKEN)}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
};

test('рекламой управляет только владелец', async () => {
  for (const [id, base] of [[1, bases[0]], [OWNER, bases[1]]] as const) {
    assert.equal((await api(id, 'GET', '/api/admin/ads', undefined, base)).status, 404);
    assert.equal((await api(id, 'PUT', '/api/admin/ads', ad, base)).status, 404);
    assert.equal((await api(id, 'DELETE', '/api/admin/ads/1', undefined, base)).status, 404);
  }
  assert.equal((await fetch(`${bases[0]}/api/admin/ads`)).status, 401);
  assert.equal((await fetch(`${bases[0]}/api/admin/ads`, { method: 'PUT', body: JSON.stringify(ad) })).status, 401);
  assert.equal(ads.listAll().length, 0);
  assert.equal((await api(1, 'GET', '/api/ads')).body.isOwner, false);
  assert.equal((await api(OWNER, 'GET', '/api/ads')).body.isOwner, true);
});

test('объявление: создать, показать, посчитать, изменить, удалить', async () => {
  const created = await api(OWNER, 'PUT', '/api/admin/ads', { ...ad, image: PNG });
  assert.equal(created.status, 200);
  const { id, imageVersion } = created.body.ads[0];
  assert.ok(imageVersion > 0);
  const seen = (await api(1, 'GET', '/api/ads')).body.ads;
  assert.deepEqual(seen, [{ id, title: 'Прессы', text: 'Скидка 10%', button: 'В магазин', url: 'https://shop.example/', position: 'bottom', legal: '', imageVersion }]);

  const image = await fetch(`${bases[0]}/api/ads/${id}/image`);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(image.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await image.arrayBuffer()).byteLength, 10);

  for (const [who, event] of [[1, 'show'], [2, 'show'], [2, 'click'], [OWNER, 'show']] as const) {
    assert.equal((await api(who, 'PUT', `/api/ads/${id}`, { event })).status, 200);
  }
  assert.equal((await api(1, 'PUT', `/api/ads/${id}`, { event: 'buy' })).status, 400);
  await api(1, 'PUT', '/api/ads/999', { event: 'show' });
  const [row] = (await api(OWNER, 'GET', '/api/admin/ads')).body.ads;
  assert.deepEqual([row.shows, row.clicks, row.weekShows, row.weekClicks], [2, 1, 2, 1]);

  const paused = (await api(OWNER, 'PUT', `/api/admin/ads/${id}`, { ...ad, title: 'Новое', active: false })).body.ads[0];
  assert.deepEqual([paused.title, paused.active, paused.imageVersion, paused.shows], ['Новое', false, imageVersion, 2]);
  assert.equal((await api(1, 'GET', '/api/ads')).body.ads.length, 0);
  await api(1, 'PUT', `/api/ads/${id}`, { event: 'show' });
  assert.equal(ads.listAll()[0].shows, 2);
  assert.equal((await api(OWNER, 'PUT', `/api/admin/ads/${id}`, { ...ad, image: null })).body.ads[0].imageVersion, 0);
  assert.equal((await fetch(`${bases[0]}/api/ads/${id}/image`)).status, 404);
  assert.equal((await api(OWNER, 'PUT', '/api/admin/ads/999', ad)).status, 404);
  assert.equal((await api(OWNER, 'DELETE', `/api/admin/ads/${id}`)).body.ads.length, 0);
});

test('частоту показа меняет только владелец, игроки получают её вместе с рекламой', async () => {
  const path = '/api/admin/ads/schedule';
  assert.deepEqual((await api(1, 'GET', '/api/ads')).body.schedule, { pauseMinutes: 10, dailyLimit: 3 });
  const schedule = { pauseMinutes: 60, dailyLimit: 1 };
  assert.equal((await api(1, 'PUT', path, schedule)).status, 404);
  assert.equal((await api(OWNER, 'PUT', path, schedule, bases[1])).status, 404);
  assert.equal((await fetch(bases[0] + path, { method: 'PUT', body: JSON.stringify(schedule) })).status, 401);
  assert.equal((await api(OWNER, 'GET', path)).status, 405);
  assert.equal((await api(OWNER, 'PUT', path, { ...schedule, dailyLimit: 0 })).status, 400);
  assert.deepEqual(ads.getSchedule(), { pauseMinutes: 10, dailyLimit: 3 });

  assert.deepEqual((await api(OWNER, 'PUT', path, schedule)).body, { schedule });
  assert.deepEqual((await api(1, 'GET', '/api/ads')).body.schedule, schedule);
  assert.deepEqual((await api(OWNER, 'GET', '/api/admin/ads')).body.schedule, schedule);
  assert.deepEqual(createAds(db).getSchedule(), schedule);
  await api(OWNER, 'PUT', path, { pauseMinutes: 5, dailyLimit: 2 });
  assert.deepEqual(ads.getSchedule(), { pauseMinutes: 5, dailyLimit: 2 });
});

test('неверная частота не принимается', () => {
  const good = { pauseMinutes: 1440, dailyLimit: 20 };
  assert.deepEqual(parseSchedule({ ...good, extra: 1 }), good);
  for (const change of [{ pauseMinutes: 0 }, { pauseMinutes: 1441 }, { pauseMinutes: 1.5 }, { pauseMinutes: '10' }, { dailyLimit: 0 }, { dailyLimit: 21 }, { dailyLimit: null }]) {
    assert.equal(parseSchedule({ ...good, ...change }), null, JSON.stringify(change));
  }
  assert.equal(parseSchedule(null), null);
});

test('последний день показа включительно', () => {
  const now = Date.parse('2026-12-26T23:00:00Z');
  ads.save(null, parseAd({ ...ad, until: '2026-12-26' })!);
  assert.equal(ads.listCurrent(now).length, 1);
  assert.equal(ads.listCurrent(now + 2 * 3600 * 1000).length, 0);
});

test('неверные объявления не принимаются', () => {
  const svg = `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`;
  const fake = `data:image/png;base64,${Buffer.from('<script>').toString('base64')}`;
  const big = `data:image/jpeg;base64,${Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(310 * 1024)]).toString('base64')}`;
  for (const change of [
    { title: ' ' }, { title: 'а'.repeat(61) }, { url: 'http://shop.example' }, { url: 'javascript:alert(1)' }, { url: 'https://t.me@evil.example/' },
    { position: 'left' }, { active: 1 }, { until: '2026-02-31' }, { until: '' }, { image: svg }, { image: fake }, { image: big }, { button: '' },
  ]) assert.equal(parseAd({ ...ad, ...change }), null, JSON.stringify(change).slice(0, 80));
  assert.equal(parseAd(null), null);
  assert.ok(parseAd({ ...ad, text: '', until: '2027-01-31' }));
});
