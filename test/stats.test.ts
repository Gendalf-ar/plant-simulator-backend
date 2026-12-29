import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.ts';
import { createBot } from '../src/bot.ts';
import { createChannelRewards, parseChannels } from '../src/channels.ts';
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
import { createAds } from '../src/ads.ts';
import { createInitData } from '../src/telegram.ts';

const DAY = 24 * 3600 * 1000;
const START = Date.parse('2026-12-01T10:00:00Z');
const TOKEN = '1:test';

const save = (totalHarvests: number, level = 1, strains: string[] = []) => ({
  game: { state: { profile: { coins: 0, experience: 0, level, totalHarvests } }, version: 4 },
  plants: { state: { plants: strains.map((strainId) => ({ strainId })) }, version: 1 },
});

test('игроки, возвращения и урожаи считаются по дням', () => {
  const db = openDatabase(':memory:');
  const saves = createSaves(db);
  saves.put(9, 0, 'a', save(40, 12, ['tomato-cherry', 'tomato-cherry', 'cactus-echinopsis']), START - 3 * DAY);
  const stats = createStats(db);
  const has = (day: number, text: string) => assert.ok(stats.describe(START + day * DAY).includes(text), `${text}\n---\n${stats.describe(START + day * DAY)}`);

  for (const id of [1, 2, 3, 1]) stats.visit(id, START);
  has(0, 'Сегодня: игроков 3, новых 3, урожаев 0');
  has(0, 'Вернулись на следующий день: пока неизвестно');
  stats.addHarvests(9, 42, START); // старый игрок: не новичок, и прежние урожаи не считаются
  has(0, 'Сегодня: игроков 4, новых 3, урожаев 2');
  stats.addHarvests(9, 41, START); // взял более старый сад
  stats.addHarvests(9, 42, START);
  has(0, 'урожаев 2');

  stats.visit(1, START + DAY);
  stats.addHarvests(1, 5, START + DAY);
  has(1, 'Сегодня: игроков 1, новых 0, урожаев 5');
  has(1, 'Вчера: игроков 4, новых 3, урожаев 2');
  has(1, 'Вернулись на следующий день: 1 из 3 (33%)');
  has(1, 'Вернулись через неделю: пока неизвестно');
  stats.visit(2, START + 7 * DAY);
  has(7, 'Вернулись через неделю: 1 из 3 (33%)');
  has(7, 'Заходили за 7 дней: 2');
  has(7, 'Уровень 10 и выше: 1 из 1 (100%)');
  has(7, '1. tomato-cherry: 2\n2. cactus-echinopsis: 1');

  createFriends(db);
  createContest(db);
  createRarity(db);
  createFairness(db);
  createReminders(db);
  createWheel(db, createJournal(db), createRarity(db));
  createMarket(db, createJournal(db));
  createPlayerRemoval(db)(1);
  has(7, 'Всего игроков: 3');
  createStats(db);
  has(7, 'Всего игроков: 3'); // перезапуск ничего не меняет
  db.close();
});

test('имена каналов', () => {
  const { warn } = console;
  console.warn = () => {};
  assert.deepEqual(parseChannels(' @garden, https://t.me/flowers ,t.me/garden, bad name,-100123,'), ['garden', 'flowers']);
  console.warn = warn;
  assert.deepEqual(parseChannels(''), []);
});

// Подставной Telegram: бот – администратор только канала garden
const members: Record<string, object> = { 7: { status: 'administrator' }, 1: { status: 'member' }, 2: { status: 'left' }, 3: { status: 'restricted', is_member: true }, 4: { status: 'kicked' } };
let isDown = false;
const sent: { chat_id: number; text: string }[] = [];
let updates: object[] = [];
const telegram = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const params = JSON.parse(body);
  const method = req.url!.split('/').pop();
  if (isDown) return void res.destroy();
  const reply = (result: unknown) => res.end(JSON.stringify({ ok: true, result }));
  const refuse = () => res.end(JSON.stringify({ ok: false, error_code: 400, description: 'chat not found' }));
  if (method === 'getMe') return reply({ id: 7, username: 'plant_bot' });
  if (method === 'getChat') return params.chat_id === '@nochannel' ? refuse() : reply({ title: 'Мой сад' });
  if (method === 'getChatMember') return reply(params.chat_id === '@garden' ? members[params.user_id] : { status: 'left' });
  if (method === 'sendMessage') sent.push(params);
  if (method === 'getUpdates') return void setTimeout(() => reply(updates.splice(0)), 20);
  return reply(true);
});

const db = openDatabase(':memory:');
const saves = createSaves(db);
const friends = createFriends(db);
const reminders = createReminders(db);
let bot: ReturnType<typeof createBot>;
let server: ReturnType<typeof createApp>;
let base = '';
const { log, warn } = console;

before(async () => {
  console.log = console.warn = () => {};
  await new Promise<void>((done) => telegram.listen(0, '127.0.0.1', done));
  bot = createBot({
    token: 'T', reminders, friends, apiUrl: `http://127.0.0.1:${(telegram.address() as AddressInfo).port}`,
    channelNames: ['garden', 'stranger', 'nochannel'], ownerId: 1, describeStats: () => 'СТАТИСТИКА',
  });
  const stats = createStats(db);
  server = createApp({
    devMode: createDevMode(db, saves), saves, friends, reminders, stats, fairness: createFairness(db), contest: createContest(db), rarity: createRarity(db), journal: createJournal(db), wheel: createWheel(db, createJournal(db), createRarity(db)), market: createMarket(db, createJournal(db)), channelRewards: createChannelRewards(db), ads: createAds(db),
    removePlayer: createPlayerRemoval(db), getChannels: bot.getChannels, isSubscribed: bot.isSubscribed, botToken: TOKEN,
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  bot.start();
  for (let i = 0; i < 200 && !bot.getInviteUrl('x'); i++) await new Promise((done) => setTimeout(done, 10));
  await bot.checkChannels();
});
after(async () => {
  await bot.stop();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  telegram.closeAllConnections();
  telegram.close();
  db.close();
  Object.assign(console, { log, warn });
});

const api = async (id: number, method: string, path: string) => {
  const res = await fetch(base + path, { method, headers: { Authorization: `tma ${createInitData({ id, first_name: 'И' }, TOKEN)}` } });
  return { status: res.status, body: (await res.json()) as any };
};

test('награда за подписку даётся один раз и только подписчикам', async () => {
  const start = await api(1, 'GET', '/api/channels');
  assert.deepEqual(start.body.channels, [{ name: 'garden', title: 'Мой сад', coins: 0, hasKit: true, giftId: null }]);
  const giftOf = async (id: number) => (await api(id, 'PUT', '/api/channels/garden')).body.channels[0].giftId;
  const gift = await giftOf(1);
  assert.ok(gift > 0);
  assert.equal(await giftOf(1), gift);
  assert.equal(await giftOf(2), null);
  assert.ok((await giftOf(3)) > gift);
  assert.equal(await giftOf(4), null);
  assert.equal((await api(1, 'GET', '/api/friends')).body.gifts.length, 0);
  assert.equal((await api(1, 'PUT', '/api/channels/stranger')).status, 404);
  assert.equal((await api(1, 'DELETE', '/api/channels/garden')).status, 405);
  assert.equal((await fetch(`${base}/api/channels`)).status, 401);
});

test('без связи с Telegram задание остаётся, а награда не теряется', async () => {
  isDown = true;
  assert.equal((await api(2, 'PUT', '/api/channels/garden')).status, 503);
  await bot.checkChannels();
  assert.equal((await api(2, 'GET', '/api/channels')).body.channels.length, 1);
  isDown = false;
});

test('статистику видит только владелец', async () => {
  const ask = async (id: number, text: string) => {
    const from = sent.length;
    updates.push({ update_id: Date.now(), message: { text, chat: { id, type: 'private' }, from: { first_name: 'И' } } });
    for (let i = 0; i < 800 && sent.length === from; i++) await new Promise((done) => setTimeout(done, 10));
    return sent[from]?.text;
  };
  assert.equal(await ask(1, '/stats'), 'СТАТИСТИКА');
  assert.match((await ask(2, '/stats'))!, /Команды/);
  assert.match((await ask(2, '/id'))!, /: 2$/);
});

test('страница владельца: монеты, уровни и покупки без имён', () => {
  const db = openDatabase(':memory:');
  // База, созданная до появления монет в статистике
  db.exec(`CREATE TABLE daily_stats (day TEXT PRIMARY KEY, players INTEGER NOT NULL DEFAULT 0, newcomers INTEGER NOT NULL DEFAULT 0,
    back_next_day INTEGER NOT NULL DEFAULT 0, back_in_week INTEGER NOT NULL DEFAULT 0, harvests INTEGER NOT NULL DEFAULT 0) STRICT;
    INSERT INTO daily_stats VALUES ('2026-11-30', 4, 0, 0, 0, 7)`);
  const saves = createSaves(db);
  const put = (id: number, level: number, coins: number, items: string[]) => {
    const data = save(1, level, ['tomato-cherry']);
    data.game.state.profile.coins = coins;
    Object.assign(data.game.state, { inventory: items.map((item) => ({ id: item, quantity: 1 })) });
    saves.put(id, 0, 'a', data, START);
  };
  const stats = createStats(db);
  put(1, 2, 100, ['led-t3', 'led-t3', 'pot-small']);
  put(2, 7, 900, ['led-t3', 'pot-large']);
  put(3, 30, 500, []);
  for (const id of [1, 2, 3]) stats.visit(id, START);
  stats.addCoins(300, START);
  stats.addCoins(-120.4, START);
  stats.addCoins(0, START);
  const today = stats.report(START, 1);
  assert.equal(today.days.length, 14);
  assert.deepEqual(today.days.at(-1), { day: '2026-12-01', players: 3, newcomers: 3, harvests: 0, earned: 300, spent: 120 });
  assert.equal(today.days.at(-2)!.harvests, 7);
  assert.equal(today.medianCoins, 500);
  assert.deepEqual(today.items, [{ id: 'led-t3', players: 2 }, { id: 'pot-large', players: 1 }]);
  assert.deepEqual(today.strains, [{ id: 'tomato-cherry', count: 3 }]);
  assert.deepEqual(today.levels.filter((g) => g.players).map((g) => [g.from, g.to, g.players, g.gone]), [[1, 2, 1, 0], [6, 9, 1, 0], [25, null, 1, 0]]);
  stats.visit(1, START + 8 * DAY);
  const later = stats.report(START + 8 * DAY);
  assert.deepEqual(later.levels.filter((g) => g.gone).map((g) => g.from), [6, 25]);
  const empty = openDatabase(':memory:');
  createSaves(empty);
  assert.equal(createStats(empty).report(START).medianCoins, 0);
});
