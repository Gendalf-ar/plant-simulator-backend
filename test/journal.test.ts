import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createAds } from '../src/ads.ts';
import { createApp } from '../src/app.ts';
import { createBackup, restoreBackup } from '../src/backups.ts';
import { createChannelRewards } from '../src/channels.ts';
import { createContest } from '../src/contest.ts';
import { openDatabase } from '../src/database.ts';
import { createDevMode } from '../src/devMode.ts';
import { createFairness } from '../src/fairness.ts';
import { createFriends } from '../src/friends.ts';
import { createJournal } from '../src/journal.ts';
import { createPlayerRemoval } from '../src/players.ts';
import { createRarity } from '../src/rarity.ts';
import { createReminders } from '../src/reminders.ts';
import { createSaves } from '../src/saves.ts';
import { createStats } from '../src/stats.ts';
import { createInitData } from '../src/telegram.ts';

const TOKEN = '1:test';
const OWNER = 1;
const db = openDatabase(':memory:');
const saves = createSaves(db);
const journal = createJournal(db);
const rarity = createRarity(db, journal);
const friends = createFriends(db);
const reminders = createReminders(db);
const server = createApp({
  saves, journal, rarity, stats: createStats(db), contest: createContest(db), channelRewards: createChannelRewards(db), ads: createAds(db),
  reminders, friends, fairness: createFairness(db), devMode: createDevMode(db, saves),
  removePlayer: createPlayerRemoval(db), ownerId: OWNER, botToken: TOKEN,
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

const LAMP = { id: 'led-t4', type: 'light', count: 1 };
/** applied: undefined – версия игры без журнала */
const garden = (coins: number, lamps: number, applied?: number) => ({
  game: {
    state: {
      profile: { coins, experience: 0, level: 1, totalHarvests: 0 },
      inventory: lamps ? [{ id: LAMP.id, type: 'equipment', quantity: lamps }] : [],
      ...(applied !== undefined && { journal: applied }),
    },
    version: 5,
  },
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
const put = (id: number, baseRevision: number, data: object, more = {}) => api(id, 'PUT', '/api/save', { baseRevision, device: 'a', data, ...more });
const dataOf = (id: number) => saves.get(id)!.data;
const events = () => Object.fromEntries(db.prepare('SELECT event, n FROM journal_days').all().map((r) => [r.event, r.n]));
const lastStored = () => Number(db.prepare('SELECT max(id) AS id FROM storage').get()!.id);

test('игрок без сделок сохраняется как раньше, со старой и новой игрой', async () => {
  assert.equal((await put(10, 0, garden(500, 1))).status, 200);
  assert.equal((await put(10, 1, garden(500, 1, 0))).status, 200);
  assert.equal((await api(10, 'GET', '/api/save')).body.journal, 0);
});

test('выставленная вещь уходит с телефона, старая копия её не вернёт', async () => {
  await put(11, 0, garden(500, 1, 0));
  assert.equal(journal.hold(11, dataOf(11), LAMP, 'nonce-11'), 'ok');
  assert.equal(journal.hold(11, dataOf(11), LAMP, 'nonce-11'), 'ok', 'повтор запроса');
  assert.equal(db.prepare('SELECT count(*) AS n FROM storage WHERE owner_id = 11').get()!.n, 1);
  assert.equal(journal.hold(11, dataOf(11), LAMP, 'nonce-11b'), 'no_item', 'вторую такую же не выставить: в саду её уже нет');

  const last = journal.getLast(11);
  assert.equal((await api(11, 'GET', '/api/save')).body.journal, last);
  for (const old of [garden(500, 1, 0), garden(500, 1)]) {
    const refused = await put(11, 1, old);
    assert.equal(refused.status, 423);
    assert.deepEqual(refused.body.entries, [{ id: last, kind: 'deal', coins: 0, items: [{ ...LAMP, count: -1 }] }]);
  }
  assert.equal(saves.get(11)!.revision, 1, 'отказ ничего не записал');
  assert.equal((await put(11, 1, garden(500, 0, last))).status, 200);
});

test('вещь не достаётся двоим, монеты переходят вместе с ней', async () => {
  await put(20, 0, garden(100, 1, 0));
  await put(21, 0, garden(1500, 0, 0));
  await put(22, 0, garden(1500, 0, 0));
  await put(23, 0, garden(10, 0, 0));
  journal.hold(20, dataOf(20), LAMP, 'nonce-20');
  const lot = lastStored();
  assert.equal(journal.sell(lot, 23, dataOf(23), 1000, 100), 'no_money');
  assert.equal(journal.sell(lot, 20, dataOf(20), 1000, 100), 'gone', 'у себя не купить');
  assert.equal(journal.sell(lot, 21, dataOf(21), 1000, 100), 'ok');
  assert.equal(journal.sell(lot, 21, dataOf(21), 1000, 100), 'ok', 'ответ потерялся, игра спросила снова');
  assert.equal(journal.sell(lot, 22, dataOf(22), 1000, 100), 'gone');
  assert.equal(journal.giveBack(20, lot), false, 'проданное не забрать');

  assert.deepEqual((await put(21, 1, garden(1500, 0, 0))).body.entries.map((e: any) => [e.coins, e.items]), [[-1000, [LAMP]]]);
  assert.deepEqual((await put(20, 1, garden(100, 1, 0))).body.entries.map((e: any) => [e.coins, e.items]), [[0, [{ ...LAMP, count: -1 }]], [900, []]]);
  assert.equal((await put(22, 1, garden(1500, 0, 0))).status, 200, 'того, кто не успел, не касается');

  // Вторая покупка на уже потраченные монеты, пока телефон о первой не знает
  await put(24, 0, garden(100, 1, 0));
  journal.hold(24, dataOf(24), LAMP, 'nonce-24');
  assert.equal(journal.sell(lastStored(), 21, dataOf(21), 1000, 100), 'no_money');
  assert.equal(journal.giveBack(24, lastStored()), true);
  assert.deepEqual((await put(24, 1, garden(100, 1, 0))).body.entries.map((e: any) => e.items[0].count), [-1, 1]);
});

test('сбой посреди сделки не меняет ничего', async () => {
  await put(30, 0, garden(100, 1, 0));
  await put(31, 0, garden(1500, 0, 0));
  journal.hold(30, dataOf(30), LAMP, 'nonce-30');
  const lot = lastStored();
  db.exec("CREATE TRIGGER crash BEFORE INSERT ON journal WHEN NEW.reason LIKE 'sold:%' BEGIN SELECT RAISE(ABORT, 'сбой'); END");
  assert.throws(() => journal.sell(lot, 31, dataOf(31), 1000, 100));
  db.exec('DROP TRIGGER crash');
  assert.ok(journal.getStored(lot), 'вещь осталась на складе');
  assert.equal(journal.getLast(31), 0, 'монеты не списаны');
  assert.equal(journal.sell(lot, 31, dataOf(31), 1000, 100), 'ok');
});

test('монеты за вещь не выглядят накруткой, а приписанные сверх сделки – выглядят', async () => {
  const price = 5_000_000;
  await put(40, 0, garden(0, 1, 0));
  await put(41, 0, garden(0, 0, 0));
  journal.hold(40, dataOf(40), LAMP, 'nonce-40');
  const rich = garden(price * 2, 0, 0) as any;
  assert.equal(journal.sell(lastStored(), 41, rich, price, 10), 'ok');
  assert.equal((await put(40, 1, garden(price - 10, 0, journal.getLast(40)))).status, 200);
  assert.equal((await put(40, 2, garden(price * 2, 0, journal.getLast(40)))).status, 422, 'второй раз те же монеты не засчитаны');
});

test('вещь из лавки: новая игра отмечает номер, старая сохраняется как раньше', async () => {
  await put(50, 0, garden(100, 0, 0));
  db.exec('BEGIN');
  journal.addDelivery(50, 777);
  db.exec('COMMIT');
  assert.equal((await put(50, 1, garden(100, 0))).status, 200, 'старая версия игры');
  const refused = await put(50, 2, garden(100, 0, 0));
  assert.deepEqual([refused.status, refused.body.entries[0].kind, refused.body.entries[0].deliveryId], [423, 'delivery', 777]);
  assert.equal((await put(50, 2, garden(100, 0, refused.body.entries[0].id))).status, 200);
});

test('отложенный сад режима разработчика догоняет сделки', async () => {
  await put(OWNER, 0, garden(100, 1, 0));
  assert.equal((await api(OWNER, 'PUT', '/api/admin/dev')).status, 200);
  journal.hold(OWNER, dataOf(OWNER), LAMP, 'nonce-dev');
  await put(OWNER, saves.get(OWNER)!.revision, garden(9e6, 0, journal.getLast(OWNER)));
  const { body } = await api(OWNER, 'DELETE', '/api/admin/dev');
  assert.equal((await put(OWNER, body.save.revision, body.save.data)).status, 423);
});

test('номер из будущего сервер поправляет, вмешательства считает без имён', async () => {
  await put(60, 0, garden(100, 0, 0));
  const ahead = await put(60, 1, garden(100, 0, 1e9));
  assert.equal(ahead.status, 423);
  assert.equal((await put(60, 1, garden(100, 0, ahead.body.rewindTo), { forced: true })).status, 200);
  const { missed, rewound, forced } = events() as Record<string, number>;
  assert.ok(missed > 0);
  assert.deepEqual([rewound, forced], [1, 1]);
  assert.match(journal.describe(), /спорных случаев 2$/);
});

test('вместе с игроком удаляются его сделки и вещи на складе', async () => {
  await put(70, 0, garden(100, 1, 0));
  journal.hold(70, dataOf(70), LAMP, 'nonce-70');
  assert.equal((await api(70, 'DELETE', '/api/me')).status, 200);
  assert.equal(journal.getLast(70), 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM storage WHERE owner_id = 70').get()!.n, 0);
  assert.equal((await put(70, 0, garden(100, 0, 0))).status, 200, 'можно начать заново');
});

test('после возврата копии номера сделок не повторяются', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plant-journal-'));
  try {
    const file = join(dir, 'game.db');
    const first = openDatabase(file);
    createSaves(first);
    const early = createJournal(first);
    early.addDelivery(1, 1);
    const { name } = await createBackup(file, join(dir, 'copies'), 3);
    early.addDelivery(1, 2);
    const seen = early.getLast(1);
    first.close();
    await restoreBackup(file, join(dir, 'copies'), name);
    const second = openDatabase(file);
    const later = createJournal(second);
    later.addDelivery(1, 3);
    assert.ok(later.getLast(1) > seen + 1000);
    second.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});
