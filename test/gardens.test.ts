import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../src/database.ts';
import { createFairness, getHourlyCoins } from '../src/fairness.ts';
import { createFriends } from '../src/friends.ts';
import { getGardenShare, listAllPlants } from '../src/gardens.ts';
import { describeGarden, findPlant } from '../src/helps.ts';
import { createJournal } from '../src/journal.ts';
import { createMarket } from '../src/market.ts';
import { createSaves, isSaveData } from '../src/saves.ts';
import type { SaveData } from '../src/saves.ts';
import { createStats } from '../src/stats.ts';

const HOUR = 3600 * 1000;
const LAMP = 'led-t1';
const plant = (plantId: string, extra = {}) => ({ plantId, strainId: `strain-${plantId}`, variety: 'tomato', stage: 'flowering', progress: 10, health: 90, waterLevel: 50, diseases: [], troubles: [], ...extra });

/** Чуть больше, чем нужно для 18 уровня */
const EXP_18 = 140_000;
const save = ({ coins = 0, exp = EXP_18, harvests = 0, places = 0, now = 1, plants = [] as object[], parked = undefined as object[] | undefined, equipment = {}, parkedEquipment = {}, items = {} as Record<string, number> } = {}): SaveData => ({
  game: {
    state: {
      profile: { coins, experience: exp, level: 18, totalHarvests: harvests },
      inventory: Object.entries(items).map(([id, quantity]) => ({ id, type: 'equipment', quantity })),
      selectedEquipment: equipment,
      ...(places && { gardenPlaces: places, gardenNow: now, parkedGarden: { selectedEquipment: parkedEquipment } }),
    },
    version: 7,
  },
  plants: { state: { plants, ...(parked && { parked }) }, version: 1 },
} as unknown as SaveData);

test('старое сохранение без второго сада остаётся годным', () => {
  assert.equal(isSaveData(save({ plants: [plant('a')] })), true);
  assert.equal(isSaveData(save({ plants: [plant('a')], parked: [plant('b')], places: 4 })), true);
  assert.equal(isSaveData(save({ parked: 'x' as unknown as object[] })), false);
  assert.equal(isSaveData(save({ plants: Array(150).fill({}), parked: Array(51).fill({}) })), false);
  assert.equal(listAllPlants(save({ plants: [plant('a')] })).length, 1);
});

test('друг видит сады по порядку, где бы хозяин ни был', () => {
  const inFirst = { data: save({ places: 4, plants: [plant('a'), plant('b')], parked: [plant('c', { troubles: ['dry'] })], equipment: { boxId: 'box-one' }, parkedEquipment: { boxId: 'box-two', targetPH: 6 } }) };
  const inSecond = { data: save({ places: 4, now: 2, parked: [plant('a'), plant('b')], plants: [plant('c', { troubles: ['dry'] })], parkedEquipment: { boxId: 'box-one' }, equipment: { boxId: 'box-two', targetPH: 6 } }) };
  for (const garden of [inFirst, inSecond]) {
    const shown = describeGarden(garden, false);
    assert.deepEqual(shown.plants.map((p) => p.strainId), ['strain-a', 'strain-b']);
    assert.deepEqual(shown.equipment, { boxId: 'box-one' });
    assert.deepEqual([shown.second!.plants.map((p) => p.strainId), shown.second!.equipment], [['strain-c'], { boxId: 'box-two' }]);
    assert.deepEqual(findPlant(garden, 2), { plantId: 'c', troubles: ['dry'] });
    assert.equal(findPlant(garden, 3), undefined);
  }
  assert.equal(describeGarden({ data: save({ plants: [plant('a')] }) }, false).second, undefined);
});

test('список друзей и статистика видят растения обоих садов', () => {
  const db = openDatabase(':memory:');
  const saves = createSaves(db);
  const friends = createFriends(db);
  const stats = createStats(db);
  saves.put(2, 0, 'a', save({ places: 4, plants: [plant('a'), plant('b', { troubles: ['dry'] })], parked: [plant('c', { troubles: ['dry'] })] }));
  saves.put(3, 0, 'a', save({ plants: [plant('c')] }));
  for (const id of [1, 2, 3]) friends.remember(id, `И${id}`);
  for (const id of [2, 3]) friends.accept(id, `И${id}`, friends.getInviteCode(1)!);
  assert.deepEqual(friends.list(1).map((f) => [f.plants, f.sick]), [[3, 2], [1, 0]]);
  assert.deepEqual(stats.report().strains.map((s) => [s.id, s.count]), [['strain-c', 2], ['strain-a', 1], ['strain-b', 1]]);
  db.close();
});

test('вещь из второго сада не продать, а лишнюю можно', () => {
  const db = openDatabase(':memory:');
  const market = createMarket(db, createJournal(db));
  market.setTester(5, true);
  const sell = (data: SaveData, id: string, nonce: string) => market.list({ id: 5, data, since: 0, isFair: true, isOwner: false, isTrial: false }, id, 80, nonce);
  const both = { places: 4, equipment: { lightId: LAMP, potId: 'pot-large' }, parkedEquipment: { lightId: LAMP, potId: 'pot-large' } };
  assert.equal(sell(save({ places: 4, parkedEquipment: { lightId: LAMP }, items: { [LAMP]: 1 } }), LAMP, 'nonce-0001'), 'in_use');
  assert.equal(sell(save({ ...both, items: { [LAMP]: 2 } }), LAMP, 'nonce-0002'), 'in_use');
  assert.equal(sell(save({ ...both, items: { [LAMP]: 3 } }), LAMP, 'nonce-0003'), 'ok');
  // Горшок выбран в обоих садах, но занят только растениями
  assert.equal(sell(save({ ...both, parked: [plant('a', { potId: 'pot-large' })], plants: [plant('b', { potId: 'pot-large' })], items: { 'pot-large': 2 } }), 'pot-large', 'nonce-0004'), 'in_use');
  assert.equal(sell(save({ ...both, parked: [plant('a', { potId: 'pot-large' })], items: { 'pot-large': 2 } }), 'pot-large', 'nonce-0005'), 'ok');
  db.close();
});

test('предел дохода выше только у купившего второй сад и только по уровню', () => {
  assert.equal(getGardenShare(save(), 25), 1);
  assert.equal(getGardenShare(save({ places: 4 }), 17), 1);
  assert.equal(getGardenShare(save({ places: 8 }), 18), 1.25);
  assert.equal(getGardenShare(save({ places: 8 }), 24), 1.5);
  assert.equal(getGardenShare(save({ places: 100 }), 99), 1);
  // Лучший возможный доход двух садов из checks/limits.mjs
  for (const [level, places, income] of [[18, 4, 469_488], [22, 6, 686_147], [25, 8, 795_767]]) {
    assert.ok(getHourlyCoins(level, getGardenShare(save({ places }), level)) > income, `уровень ${level}`);
  }
});

test('второй сад нельзя получить даром, а честная покупка проходит', () => {
  const db = openDatabase(':memory:');
  const fairness = createFairness(db);
  const start = save({ coins: 700_000 });
  // Дорогой старый сад сервер впервые видит у каждого по-своему, поэтому запись первая
  fairness.check(1, start, null, 0);
  assert.equal(fairness.check(1, save({ coins: 700_000, places: 4 }), start, 1000), 'refused');
  fairness.check(2, start, null, 0);
  assert.notEqual(fairness.check(2, save({ coins: 200_000, places: 4 }), start, 1000), 'refused');
  // Покупка не возвращает запас, как возвращала бы лампа, которую можно продать
  assert.equal(fairness.check(2, save({ coins: 450_000, places: 4 }), save({ coins: 200_000, places: 4 }), 2000), 'refused');
  // За час двум садам можно больше, чем одному
  const hour = save({ coins: 200_000 + 540_000, harvests: 100, places: 4 });
  assert.notEqual(fairness.check(2, hour, save({ coins: 200_000, places: 4 }), HOUR), 'refused');
  fairness.check(3, start, null, 0);
  assert.equal(fairness.check(3, save({ coins: 700_000 + 540_000, harvests: 100 }), start, HOUR), 'refused');
  db.close();
});
