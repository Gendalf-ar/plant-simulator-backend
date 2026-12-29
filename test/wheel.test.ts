import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../src/database.ts';
import { createDevMode } from '../src/devMode.ts';
import { GOODS } from '../src/goods.ts';
import { createJournal } from '../src/journal.ts';
import { createRarity } from '../src/rarity.ts';
import { createSaves } from '../src/saves.ts';
import type { SaveData } from '../src/saves.ts';
import { BAG, createWheel, GUARANTEE, listPrizes, MAX_PRIZE_PRICE, SECTORS, SUPPLIES } from '../src/wheel.ts';
import type { Spinner } from '../src/wheel.ts';

const DAY = 86_400_000;
const NOW = Date.UTC(2027, 0, 10, 12);
/** Опыт, с которого начинается уровень */
const LEVEL_EXP: Record<number, number> = { 1: 0, 5: 1445, 12: 28_785, 25: 510_000 };

const setup = (roll: (max: number) => number) => {
  const db = openDatabase(':memory:');
  createDevMode(db, createSaves(db));
  const journal = createJournal(db), rarity = createRarity(db, journal);
  return { db, journal, rarity, wheel: createWheel(db, journal, rarity, roll) };
};
const player = (level = 1, inventory: { id: string; quantity: number }[] = [], extra: Partial<Spinner> = {}): Spinner => ({
  id: 1, isFair: true, isTrial: false, ...extra,
  data: {
    game: { state: { profile: { coins: 100, experience: LEVEL_EXP[level], level, totalHarvests: 1 }, inventory, journal: 0 } as unknown as SaveData['game']['state'], version: 5 },
    plants: { state: { plants: [] }, version: 1 },
  },
});
/** Первое число, при котором выпадает этот сектор */
const rollFor = (id: string) => SECTORS.slice(0, SECTORS.findIndex((s) => s.id === id)).reduce((sum, s) => sum + s.chance, 0);

test('шансы складываются в 100%, монеты растут с уровнем', () => {
  assert.equal(SECTORS.reduce((sum, { chance }) => sum + chance, 0), 100);
  const { wheel } = setup(() => 0);
  const coins = (level: number) => wheel.describe(player(level), NOW).sectors.find((s) => s.id === 'coins-s') as { coins: number };
  assert.equal(coins(1).coins, 100);
  assert.equal(coins(5).coins, 200);
  assert.equal(coins(25).coins, 700);
});

test('одно вращение в день: повтор и перевод часов ничего не дают', () => {
  const { wheel, journal } = setup(() => rollFor('coins-m'));
  assert.equal(wheel.spin(player(), NOW), 'ok');
  assert.equal(wheel.spin(player(), NOW), 'wait');
  assert.equal(wheel.spin(player(), NOW - 5 * DAY), 'wait');
  assert.equal(wheel.describe(player(), NOW).canSpin, false);
  assert.equal(journal.sumCoins(1, 0, 1e9), 200);
  const { nextAt } = wheel.describe(player(), NOW);
  assert.equal(new Date(nextAt).toISOString(), '2027-01-10T21:00:00.000Z'); // полночь по Москве
  assert.equal(wheel.spin(player(), nextAt - 1), 'wait');
  assert.equal(wheel.spin(player(), nextAt), 'ok');
  assert.equal(wheel.spin(player(), nextAt + 9 * DAY), 'ok');
  assert.equal(journal.sumCoins(1, 0, 1e9), 600);
  assert.equal(wheel.describe(player(), nextAt + 9 * DAY).misses, 3); // пропуск дней счёт не сбросил
});

test('жетоны и припасы доходят до игрока', () => {
  const tokens = setup(() => rollFor('tokens'));
  tokens.wheel.spin(player(), NOW);
  assert.equal(tokens.rarity.describe(1, NOW).tokens, 3);
  const supplies = setup((max) => (max === 100 ? rollFor('supplies') : 0));
  supplies.wheel.spin(player(), NOW);
  assert.equal(supplies.journal.countOwned(1, player().data!, SUPPLIES[0].id), SUPPLIES[0].count);
  for (let level = 1; level <= 60; level++) assert.ok(SUPPLIES.some((s) => s.level <= level && level <= (s.until ?? Infinity)));
});

test('главный приз: выбор одной вещи, второй раз и чужое не взять', () => {
  const { wheel, journal } = setup(() => 0);
  const me = player(12);
  assert.equal(wheel.spin(me, NOW), 'ok');
  const { options } = wheel.describe(me, NOW).last!;
  assert.equal(options!.length, 3);
  assert.ok(options!.includes('press-basilisk'));
  assert.equal(journal.getLast(1), 0); // пока не выбрал, ничего не выдано
  assert.equal(wheel.spin(me, NOW + DAY), 'choose');
  assert.equal(wheel.choose(me, 'led-t7'), 'bad_request');
  assert.equal(wheel.choose(me, 'constructor'), 'bad_request');
  assert.equal(wheel.choose(me, options![0]), 'ok');
  assert.equal(wheel.choose(me, options![0]), 'ok');
  assert.equal(wheel.choose(me, options![1]), 'bad_request');
  assert.equal(journal.countOwned(1, me.data!, options![0]), 1);
  assert.equal(journal.countOwned(1, me.data!, options![1]), 0);
  assert.equal(journal.countWon(1, options![0]), 1);
  assert.equal(wheel.spin(me, NOW + DAY), 'ok');
});

test('главный приз точно выпадает на тридцатом вращении', () => {
  const { wheel } = setup(() => 99);
  for (let i = 1; i < GUARANTEE; i++) {
    wheel.spin(player(), NOW + i * DAY);
    assert.notEqual(wheel.describe(player(), NOW + i * DAY).last!.sector, 'main');
  }
  assert.equal(wheel.describe(player(), NOW + GUARANTEE * DAY).misses, GUARANTEE - 1);
  wheel.spin(player(), NOW + GUARANTEE * DAY);
  assert.equal(wheel.describe(player(), NOW + GUARANTEE * DAY).last!.sector, 'main');
  assert.equal(wheel.describe(player(), NOW + GUARANTEE * DAY).misses, 0);
});

test('в призах только дорогие вещи своего уровня, которых нет', () => {
  for (let level = 1; level <= 40; level++) {
    for (const id of listPrizes(level, () => false)) assert.ok(GOODS[id].level <= level && GOODS[id].price <= MAX_PRIZE_PRICE, id);
  }
  assert.ok(listPrizes(5, () => false).includes('press-neo'));
  // Большая вещь отменяет маленькую той же линейки
  assert.ok(!listPrizes(25, (id) => id === 'cooler-split').some((id) => id.startsWith('cooler')));
  const all = setup(() => 0);
  const rich = player(25, Object.keys(GOODS).map((id) => ({ id, quantity: 1 })));
  all.wheel.spin(rich, NOW);
  assert.deepEqual(all.wheel.describe(rich, NOW).last!.options, [BAG]);
  assert.equal(all.wheel.choose(rich, BAG), 'ok');
  assert.equal(all.journal.sumCoins(1, 0, 1e9), 14_000);
});

test('без сада на сервере, в пробном саду и после накрутки колесо закрыто', () => {
  const { wheel } = setup(() => 0);
  for (const closed of [{ ...player(), data: null }, player(1, [], { isTrial: true }), player(1, [], { isFair: false })]) {
    assert.equal(wheel.spin(closed, NOW), 'closed');
    assert.equal(wheel.choose(closed, BAG), 'closed');
    assert.equal(wheel.describe(closed, NOW).canSpin, false);
  }
});

test('на деле шансы такие, как написано', () => {
  const { wheel } = setup((max) => Math.floor(Math.random() * max));
  const seen: Record<string, number> = {};
  const count = 20_000;
  for (let id = 1; id <= count; id++) {
    wheel.spin({ ...player(), id }, NOW);
    const { sector } = wheel.describe({ ...player(), id }, NOW).last!;
    seen[sector] = (seen[sector] ?? 0) + 1;
  }
  for (const { id, chance } of SECTORS) {
    const share = chance / 100;
    assert.ok(Math.abs(seen[id] / count - share) < 5 * Math.sqrt((share * (1 - share)) / count), `${id}: ${seen[id]}`);
  }
});
