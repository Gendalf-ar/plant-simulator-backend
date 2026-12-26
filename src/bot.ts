import { setTimeout as sleep } from 'node:timers/promises';
import type { Friends } from './friends.ts';
import type { Reminders } from './reminders.ts';
import { cleanName } from './telegram.ts';

const POLL_SECONDS = 50;
const REMIND_EVERY_MS = 20_000;
const RETRY_MS = 5000;
/** Telegram разрешает ботам около 30 сообщений в секунду */
const SEND_PAUSE_MS = 50;

const PRIVACY_TEXT = `Что хранит игра:
– номер и имя из Telegram, чтобы узнавать вас и показывать имя друзьям;
– ваш сад: прогресс, растения и вещи;
– список друзей и подарки;
– время, когда созреет урожай, чтобы прислать напоминание.

Телефон, переписку и контакты игра не видит. Другим компаниям данные не передаются.

Удалить всё можно в игре: «Профиль», кнопка «Удалить мои данные». Из резервных копий они исчезнут в течение двух недель.`;

export interface BotOptions {
  token: string;
  reminders: Reminders;
  friends: Friends;
  /** Адрес игры, обязательно https:// */
  gameUrl?: string;
  apiUrl?: string;
}

interface Update {
  update_id: number;
  message?: { text?: string; chat: { id: number; type: string }; from?: { first_name?: string } };
  callback_query?: { id: string; data?: string; from: { id: number }; message?: { message_id: number } };
}

class TelegramError extends Error {
  code: number;
  retryAfter: number;
  constructor(code: number, description: string, retryAfter = 0) {
    super(description);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/** «1 растение созрело», «3 растения созрели», «5 растений созрели» */
export const describeHarvest = (count: number): string => {
  const tens = count % 100;
  const ones = count % 10;
  if (ones === 1 && tens !== 11) return `${count} растение созрело`;
  if (ones >= 2 && ones <= 4 && (tens < 12 || tens > 14)) return `${count} растения созрели`;
  return `${count} растений созрели`;
};

export const createBot = ({ token, reminders, friends, gameUrl, apiUrl = 'https://api.telegram.org' }: BotOptions) => {
  const stopping = new AbortController();
  const { signal } = stopping;

  const call = async <T,>(method: string, params: object = {}, timeoutMs = 15_000): Promise<T> => {
    const response = await fetch(`${apiUrl}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    const body = (await response.json()) as { ok: boolean; result: T; error_code: number; description: string; parameters?: { retry_after?: number } };
    if (!body.ok) throw new TelegramError(body.error_code, body.description, body.parameters?.retry_after);
    return body.result;
  };

  const playRow = gameUrl ? [[{ text: '🌱 Играть', web_app: { url: gameUrl } }]] : [];
  const keyboard = (enabled: boolean) => ({
    inline_keyboard: [
      ...playRow,
      [enabled
        ? { text: '🔕 Выключить напоминания', callback_data: 'reminders:off' }
        : { text: '🔔 Включить напоминания', callback_data: 'reminders:on' }],
    ],
  });
  const send = (chatId: number, text: string, enabled = true) =>
    call('sendMessage', { chat_id: chatId, text, reply_markup: keyboard(enabled) });

  const setReminders = (playerId: number, enabled: boolean) => {
    reminders.setEnabled(playerId, enabled);
    return enabled
      ? 'Напоминания включены. Напишу, когда урожай созреет. Ночью не беспокою.'
      : 'Напоминания выключены.';
  };

  /** Открывает приглашение из ссылки и возвращает строку для приветствия */
  const acceptInvite = (playerId: number, name: string, code: string): string => {
    const invite = friends.accept(playerId, name, code);
    switch (invite.status) {
      case 'friends':
        return `Теперь вы друзья с игроком ${invite.name}: вы видите уровень и урожаи друг друга.`
          + (invite.isNew ? ' В игре вас ждёт подарок: «Награды», вкладка «Друзья».' : '');
      case 'already':
        return `Вы уже друзья с игроком ${invite.name}.`;
      case 'self':
        return 'Это ваша ссылка. Отправьте её другу.';
      case 'full':
        return 'Добавить друга не получилось: список друзей заполнен.';
      case 'unknown':
        return 'Приглашение не найдено. Попросите друга прислать ссылку ещё раз.';
    }
  };

  const handle = async ({ message, callback_query: query }: Update) => {
    if (query) {
      const enabled = query.data === 'reminders:on';
      if (!enabled && query.data !== 'reminders:off') return;
      const text = setReminders(query.from.id, enabled);
      await call('answerCallbackQuery', { callback_query_id: query.id, text });
      if (query.message) {
        await call('editMessageReplyMarkup', { chat_id: query.from.id, message_id: query.message.message_id, reply_markup: keyboard(enabled) });
      }
      return;
    }
    // В группах бот молчит. В личном чате его номер совпадает с номером игрока
    if (message?.chat.type !== 'private') return;
    const { id } = message.chat;
    const command = message.text?.split(/[\s@]/)[0];
    const name = cleanName(message.from?.first_name);
    if (command === '/start') {
      const code = message.text!.split(/\s+/)[1]?.match(/^f_([\w-]+)$/)?.[1];
      const invite = code ? `\n\n${acceptInvite(id, name, code)}` : '';
      friends.remember(id, name);
      reminders.setEnabled(id, true);
      await send(id, `Привет! Это симулятор растений: сажайте, поливайте и собирайте урожай.${invite}\n\nЯ напишу, когда урожай созреет. Ночью не беспокою.`);
    } else if (command === '/on' || command === '/off') {
      await send(id, setReminders(id, command === '/on'), command === '/on');
    } else if (command === '/privacy') {
      await call('sendMessage', { chat_id: id, text: PRIVACY_TEXT });
    } else {
      await call('sendMessage', {
        chat_id: id,
        text: 'Команды:\n/start – открыть игру\n/on – включить напоминания\n/off – выключить напоминания\n/privacy – какие данные хранятся',
        ...(gameUrl && { reply_markup: { inline_keyboard: playRow } }),
      });
    }
  };

  const describeError = (error: unknown) =>
    error instanceof TelegramError ? `${error.code} ${error.message}` : 'нет связи с Telegram';

  const pause = (ms: number) => sleep(ms, undefined, { signal }).catch(() => {});

  let username = '';
  const setUp = async () => {
    username = (await call<{ username: string }>('getMe')).username;
    await call('setMyCommands', {
      commands: [
        { command: 'start', description: 'Открыть игру' },
        { command: 'on', description: 'Включить напоминания' },
        { command: 'off', description: 'Выключить напоминания' },
        { command: 'privacy', description: 'Какие данные хранятся' },
      ],
    });
    if (gameUrl) await call('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Играть', web_app: { url: gameUrl } } });
  };

  const poll = async () => {
    let offset = 0;
    let isSetUp = false;
    let lastError = '';
    while (!signal.aborted) {
      try {
        if (!isSetUp) {
          await setUp();
          isSetUp = true;
          console.log('Бот запущен');
        }
        const updates = await call<Update[]>(
          'getUpdates',
          { offset, timeout: POLL_SECONDS, allowed_updates: ['message', 'callback_query'] },
          (POLL_SECONDS + 10) * 1000
        );
        lastError = '';
        for (const update of updates) {
          offset = update.update_id + 1;
          await handle(update).catch((error) => {
            if (!signal.aborted) console.error('Бот не смог ответить:', describeError(error));
          });
        }
      } catch (error) {
        if (signal.aborted) return;
        // Telegram отвечает 401 или 404 на неверный токен: повторять бесполезно
        if (error instanceof TelegramError && (error.code === 401 || error.code === 404)) {
          console.error('Бот не запущен: Telegram не принял BOT_TOKEN. Сохранения при этом работают');
          stopping.abort();
          return;
        }
        const text = describeError(error);
        if (text !== lastError) console.error('Бот ждёт связи:', text);
        lastError = text;
        await pause(error instanceof TelegramError ? Math.max(RETRY_MS, error.retryAfter * 1000) : RETRY_MS);
      }
    }
  };

  /** Отправляет наступившие напоминания */
  const remind = async () => {
    for (const { playerId, count } of reminders.takeDue()) {
      try {
        await send(playerId, `🧺 Урожай готов: ${describeHarvest(count)}. Пора собирать!`);
      } catch (error) {
        if (error instanceof TelegramError && (error.code === 403 || error.code === 400)) {
          // Игрок заблокировал бота или удалил аккаунт
          reminders.setEnabled(playerId, false);
        } else {
          const delay = error instanceof TelegramError ? error.retryAfter * 1000 : 0;
          reminders.retry(playerId, Date.now() + delay, count);
        }
      }
      if (!signal.aborted) await pause(SEND_PAUSE_MS);
    }
  };

  const remindLoop = async () => {
    while (!signal.aborted) {
      await remind();
      await pause(REMIND_EVERY_MS);
    }
  };

  let work: Promise<unknown> = Promise.resolve();
  return {
    start() {
      work = Promise.all([poll(), remindLoop()]);
    },
    async stop() {
      stopping.abort();
      await work;
    },
    remind,
    getInviteUrl: (code: string) => (username ? `https://t.me/${username}?start=f_${code}` : null),
  };
};
