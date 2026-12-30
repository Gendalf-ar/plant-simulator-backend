import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAds, parseAd } from '../src/ads.ts';
import { createChannelRewards } from '../src/channels.ts';
import { ATTEMPTS, createContest } from '../src/contest.ts';
import { openDatabase } from '../src/database.ts';
import { createDevMode } from '../src/devMode.ts';
import { createFairness } from '../src/fairness.ts';
import { createFriends } from '../src/friends.ts';
import { createJournal } from '../src/journal.ts';
import { createMarket } from '../src/market.ts';
import { createPlayerRemoval } from '../src/players.ts';
import { createRarity } from '../src/rarity.ts';
import { createReminders } from '../src/reminders.ts';
import { createSaves, isSaveData } from '../src/saves.ts';
import { createStats } from '../src/stats.ts';
import { createTraces } from '../src/traces.ts';
import { createWheel } from '../src/wheel.ts';

const DAY = 86_400_000;
const createGame = () => {
  const db = openDatabase(':memory:');
  const saves = createSaves(db);
  const friends = createFriends(db);
  const journal = createJournal(db);
  const rarity = createRarity(db, journal);
  const wheel = createWheel(db, journal, rarity);
  const contest = createContest(db);
  const ads = createAds(db);
  createReminders(db); createFairness(db); createStats(db); createChannelRewards(db); createDevMode(db, saves); createMarket(db, journal);
  return { db, saves, friends, rarity, wheel, contest, ads, remove: createPlayerRemoval(db) };
};
const garden = (extra: object = {}) => ({
  game: { version: 5, state: { profile: { coins: 100, experience: 0, level: 1, totalHarvests: 1 }, inventory: [], ...extra } },
  plants: { version: 1, state: { plants: [] } },
});
const nest = (depth: number) => JSON.parse('['.repeat(depth) + ']'.repeat(depth));

test('слишком вложенную запись и мусор в списках сервер не принимает', () => {
  assert.ok(isSaveData(garden()));
  assert.ok(isSaveData(garden({ x: nest(20) })));
  assert.ok(!isSaveData(garden({ x: nest(3000) })));
  assert.ok(!isSaveData(garden({ inventory: ['x'] })));
  assert.ok(!isSaveData(garden({ inventory: 5 })));
  assert.ok(!isSaveData({ ...garden(), plants: { version: 1, state: { plants: [null] } } }));
});

test('испорченная запись в базе не мешает запуску', () => {
  const { db } = createGame();
  db.prepare('INSERT INTO saves VALUES (5, 1, ?, 1, ?)').run('d', '['.repeat(3000) + ']'.repeat(3000));
  db.prepare('INSERT INTO saves VALUES (6, 1, ?, 1, ?)').run('d', JSON.stringify(garden()));
  createStats(db);
  assert.deepEqual(db.prepare('SELECT player_id FROM visits').all().map((r) => r.player_id), [6]);
});

test('удаление данных не возвращает попытки турнира', () => {
  const { contest, remove } = createGame();
  const press = (i: number) => contest.press(1, { temperature: 80 + i, seconds: 90, tons: 3, micron: 50 });
  assert.ok(press(0) && press(1) && press(2));
  remove(1);
  assert.equal(contest.describe(1).attemptsLeft, ATTEMPTS - 3);
  assert.ok(press(3));
  remove(1);
  remove(1);
  assert.equal(contest.describe(1).attemptsLeft, ATTEMPTS - 4);
  for (let i = 4; i < ATTEMPTS; i++) assert.ok(press(i));
  assert.equal(press(99 - 80), false);
  assert.equal(contest.describe(2).attemptsLeft, ATTEMPTS);
  assert.equal(contest.describe(1, Date.now() + 7 * DAY).attemptsLeft, ATTEMPTS);
});

test('удаление данных не даёт второго вращения в тот же день', () => {
  const { wheel, remove } = createGame();
  const spinner = { id: 1, data: garden(), isFair: true, isTrial: false };
  assert.equal(wheel.spin(spinner), 'ok');
  remove(1);
  assert.equal(wheel.describe(spinner).canSpin, false);
  assert.equal(wheel.spin(spinner), 'wait');
  assert.equal(wheel.spin(spinner, Date.now() + DAY), 'ok');
});

test('один игрок не потратит общий код за всех', () => {
  const { rarity, remove } = createGame();
  rarity.createCode({ itemId: null, tokens: 5, uses: 2, note: '' });
  const { code } = rarity.listCodes().codes[0];
  for (let i = 0; i < 5; i++) {
    assert.equal(rarity.useCode(1, code).result, 'ok');
    remove(1);
  }
  assert.equal(rarity.listCodes().codes[0].used, 0);
  assert.equal(rarity.useCode(2, code).result, 'ok');
});

test('подарок за одного и того же новичка второй раз не дают', () => {
  const { friends, remove } = createGame();
  friends.remember(1, 'Стас');
  const code = friends.getInviteCode(1)!;
  assert.deepEqual(friends.accept(2, 'Маша', code), { status: 'friends', name: 'Стас', isNew: true });
  friends.rewardInviter(2);
  remove(2);
  assert.deepEqual(friends.accept(2, 'Маша', code), { status: 'friends', name: 'Стас', isNew: false });
  friends.rewardInviter(2);
  assert.equal(friends.listGifts(1).length, 1);
  assert.equal(friends.listGifts(2).length, 0);
});

test('один игрок не накрутит рекламу', () => {
  const { ads } = createGame();
  ads.save(null, parseAd({ title: 'А', text: '', button: 'Б', url: 'https://a.example', position: 'top', legal: '', active: true, until: null })!);
  for (let i = 0; i < 100; i++) ads.count(1, 'click', 7);
  ads.count(1, 'click', 8);
  assert.equal(ads.listAll()[0].clicks, 21);
});

test('в отметке нет номера игрока, и через восемь дней она пропадает', () => {
  const db = openDatabase(':memory:');
  const traces = createTraces(db, 'ключ');
  traces.leave(123456, { week: 1, attempts: 2, wheelDay: 3 });
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM traces').all()).includes('123456'));
  assert.ok(traces.get(123456));
  assert.equal(createTraces(db, 'другой').get(123456), null);
  traces.leave(5, { week: null, attempts: 0, wheelDay: null }, Date.now() + 9 * DAY);
  assert.equal(db.prepare('SELECT count(*) AS n FROM traces').get()!.n, 1);
});
