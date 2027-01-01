import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createBot, describeHarvest } from '../src/bot.ts';
import { openDatabase } from '../src/database.ts';
import { createFriends } from '../src/friends.ts';
import { createReminders } from '../src/reminders.ts';
import { createSaves } from '../src/saves.ts';

// Подставной Telegram: отдаёт заготовленные события и записывает запросы бота
interface Call { method: string; params: any }
let calls: Call[] = [];
let updates: object[] = [];
let answer: (call: Call) => object | undefined = () => undefined;
let nextId = 1;
const telegram = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const call = { method: req.url!.split('/').pop()!, params: JSON.parse(body) };
  calls.push(call);
  const reply = answer(call);
  if (!reply && call.method === 'getUpdates' && !updates.length) {
    await new Promise((done) => setTimeout(done, 20));
  }
  const result = call.method === 'getUpdates' ? updates.splice(0) : call.method === 'getMe' ? { username: 'plant_bot' } : true;
  res.end(JSON.stringify(reply ?? { ok: true, result }));
});
const db = openDatabase(':memory:');
createSaves(db);
const reminders = createReminders(db);
const friends = createFriends(db);
let apiUrl = '';
const newBot = (gameUrl?: string) => createBot({ token: 'T', reminders, friends, gameUrl, apiUrl });

before(async () => {
  await new Promise<void>((done) => telegram.listen(0, '127.0.0.1', done));
  apiUrl = `http://127.0.0.1:${(telegram.address() as AddressInfo).port}`;
});
after(() => {
  telegram.closeAllConnections();
  telegram.close();
  db.close();
});

const sent = (method: string) => calls.filter((c) => c.method === method).map((c) => c.params);
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((done) => setTimeout(done, 10));
  assert.ok(check(), 'не дождались');
};
const message = (id: number, text: string, type = 'private') => updates.push({ update_id: nextId++, message: { text, chat: { id, type }, from: { first_name: ` Игрок\n${id} ` } } });
const isOn = (id: number) => {
  reminders.plan(id, [{ at: 1, count: 1 }]);
  return reminders.takeDue(1).length === 1;
};

test('склонение', () => {
  assert.deepEqual([1, 2, 5, 11, 12, 21, 23, 112].map(describeHarvest), [
    '1 растение созрело', '2 растения созрели', '5 растений созрели', '11 растений созрели',
    '12 растений созрели', '21 растение созрело', '23 растения созрели', '112 растений созрели',
  ]);
});

test('команды и кнопки', async () => {
  const bot = newBot('https://game.example/');
  bot.start();
  try {
    await until(() => sent('getUpdates').length > 0);
    assert.equal(sent('setChatMenuButton')[0].menu_button.web_app.url, 'https://game.example/');
    assert.equal(isOn(1), false);

    message(1, '/start ref');
    message(-5, '/start', 'group');
    await until(() => sent('sendMessage').length === 1);
    assert.equal(sent('sendMessage')[0].reply_markup.inline_keyboard[0][0].web_app.url, 'https://game.example/');
    assert.equal(isOn(1), true);

    updates.push({ update_id: nextId++, callback_query: { id: 'q', data: 'reminders:off', from: { id: 1 }, message: { message_id: 3 } } });
    await until(() => sent('editMessageReplyMarkup').length === 1);
    assert.equal(sent('editMessageReplyMarkup')[0].reply_markup.inline_keyboard[1][0].callback_data, 'reminders:on');
    assert.equal(isOn(1), false);

    const url = bot.getInviteUrl(friends.getInviteCode(1)!)!;
    assert.match(url, /^https:\/\/t\.me\/plant_bot\?start=f_[\w-]{12}$/);
    message(2, `/start ${url.split('=')[1]}`);
    await until(() => sent('sendMessage').length === 2);
    assert.match(sent('sendMessage')[1].text, /друзья с игроком Игрок 1:.*подарок/);
    assert.equal(friends.list(1)[0].name, 'Игрок 2');
    calls = calls.filter((c) => c.params.chat_id !== 2);

    message(1, '/on');
    message(1, 'привет');
    await until(() => sent('sendMessage').length === 3);
    assert.equal(isOn(1), true);
    assert.equal(sent('sendMessage').some((m) => m.chat_id === -5), false);
    await until(() => sent('getUpdates').at(-1).offset === nextId);
  } finally {
    await bot.stop();
  }
});

test('ссылка на опыт открывает его и не включает напоминания тем, кто их выключил', async () => {
  calls = [];
  const bot = newBot('https://game.example/');
  reminders.setEnabled(11, false);
  bot.start();
  try {
    // Первый запрос мог остаться от прошлого бота: он забрал бы сообщения себе
    await until(() => sent('getUpdates').length > 1);
    const code = '03_19__________tomato-cherny-prince';
    message(11, `/start e_${code}`);
    message(12, `/start e_${code}`);
    message(13, '/start e_"><b>плохая-ссылка-на-опыт');
    await until(() => sent('sendMessage').length === 3);
    const urls = sent('sendMessage').map((m) => m.reply_markup.inline_keyboard[0][0].web_app.url);
    assert.deepEqual(urls, [`https://game.example/lab?try=${code}`, `https://game.example/lab?try=${code}`, 'https://game.example/']);
    assert.deepEqual([isOn(11), isOn(12)], [false, true]);
    assert.deepEqual(sent('sendMessage').slice(0, 2).map((m) => m.text.includes('/off')), [false, true]);
  } finally {
    await bot.stop();
  }
});

test('напоминание приходит один раз, при сбое повторяется, заблокировавшим не пишет', async () => {
  const bot = newBot();
  reminders.setEnabled(1, true);
  reminders.setEnabled(2, true);
  reminders.plan(1, [{ at: 1, count: 2 }]);
  reminders.plan(2, [{ at: 1, count: 1 }]);
  reminders.plan(3, [{ at: 1, count: 1 }]);

  calls = [];
  answer = ({ params }) => params.chat_id === 2 ? { ok: false, error_code: 403, description: 'blocked' } : { ok: false, error_code: 502, description: 'bad gateway' };
  await bot.remind();
  assert.deepEqual(sent('sendMessage').map((m) => m.chat_id), [1, 2]);

  calls = [];
  answer = () => undefined;
  await bot.remind();
  await bot.remind();
  assert.equal(sent('sendMessage').length, 1);
  assert.match(sent('sendMessage')[0].text, /2 растения созрели/);
  assert.equal(isOn(2), false);

  reminders.plan(1, [{ at: 1, count: 1 }]);
  answer = () => ({ ok: false, error_code: 429, description: 'slow', parameters: { retry_after: 60 } });
  await bot.remind();
  answer = () => undefined;
  calls = [];
  await bot.remind();
  assert.equal(calls.length, 0);
  assert.equal(reminders.takeDue(Date.now() + 61_000).length, 1);
});

test('о непогоде бот предупреждает один раз и только тех, у кого включены сообщения', async () => {
  const bot = newBot();
  reminders.setEnabled(1, true);
  reminders.setEnabled(2, false);
  const at = Date.now() - 1000;
  reminders.plan(1, [{ at, count: 1, storm: 'rain' }]);
  reminders.plan(2, [{ at, count: 1, storm: 'wind' }]);
  calls = [];
  answer = () => undefined;
  await bot.remind();
  await bot.warn();
  await bot.warn();
  assert.deepEqual(sent('sendMessage').map((m) => m.chat_id), [1]);
  assert.match(sent('sendMessage')[0].text, /ливень/);
});

test('неверный токен останавливает бота, а не сервер', async () => {
  answer = () => ({ ok: false, error_code: 401, description: 'Unauthorized' });
  calls = [];
  const bot = newBot();
  bot.start();
  await until(() => calls.length > 0);
  await bot.stop();
  assert.equal(calls.length, 1);
  answer = () => undefined;
});
