import { setTimeout as sleep } from 'node:timers/promises';
import type { Channel } from './channels.ts';
import type { Friends } from './friends.ts';
import type { Reminders, StormKind } from './reminders.ts';
import { cleanName } from './telegram.ts';

const STORM_TEXT: Record<StormKind, string> = {
  frost: '❄️ Через полчаса заморозок. Укройте растения, чтобы они не замёрзли.',
  heat: '☀️ Через полчаса сильная жара. Полейте растения и натяните сетку.',
  rain: '🌧 Через полчаса ливень. Поставьте навес и пока не поливайте.',
  wind: '💨 Через полчаса сильный ветер. Подвяжите кусты.',
};

const POLL_SECONDS = 50;
const REMIND_EVERY_MS = 20_000;
const RETRY_MS = 5000;
/** Telegram разрешает ботам около 30 сообщений в секунду */
const SEND_PAUSE_MS = 50;
const CHECK_CHANNELS_EVERY_MS = 10 * 60_000;

const PRIVACY_TEXT = `Что хранит игра:
– номер и имя из Telegram, чтобы узнавать вас и показывать имя друзьям;
– ваш сад: прогресс, растения, вещи и ответ, что вам есть 18 лет;
– список друзей, подарки и кто кому полил сад. Друзья видят имя, уровень, число урожаев и сад друг друга;
– время, когда созреет урожай или придёт непогода, чтобы прислать напоминание;
– первый и последний день в игре, чтобы считать, сколько людей играет;
– отметка о награде за подписку на канал. Подписку игра проверяет, только когда вы сами нажмёте «Проверить».

Телефон, переписку и контакты игра не видит. Другим компаниям данные не передаются.

Удалить всё можно в игре: «Профиль», кнопка «Удалить мои данные». Из резервных копий они исчезнут в течение двух недель. Ещё восемь дней хранится отметка без имени и номера, чтобы удаление не давало новых попыток в турнире и на колесе.`;

export interface BotOptions {
  token: string;
  reminders: Reminders;
  friends: Friends;
  /** Адрес игры, обязательно https:// */
  gameUrl?: string;
  apiUrl?: string;
  /** Каналы, за подписку на которые игра дарит подарки */
  channelNames?: string[];
  /** Номер владельца в Telegram: только ему бот отвечает на /stats */
  ownerId?: number;
  describeStats?: () => string;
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

export const createBot = ({
  token, reminders, friends, gameUrl, apiUrl = 'https://api.telegram.org', channelNames = [], ownerId, describeStats,
}: BotOptions) => {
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
    // Знаки проверяет и сама игра, а здесь важно не пустить в адрес ничего лишнего
    const experiment = command === '/start' && gameUrl ? message.text!.split(/\s+/)[1]?.match(/^e_([\w-]{16,62})$/)?.[1] : undefined;
    if (experiment) {
      friends.remember(id, name);
      const isNew = reminders.greet(id);
      await call('sendMessage', {
        chat_id: id,
        text: `Вам прислали опыт из лаборатории. Растения проживут всю жизнь за полминуты, а вы угадайте, какое даст лучший урожай.\n\nИгра для взрослых, 18+.${isNew ? ' Когда в вашем саду созреет урожай, я напишу. Выключить: /off' : ''}`,
        reply_markup: { inline_keyboard: [[{ text: '🔬 Открыть опыт', web_app: { url: `${gameUrl!.replace(/\/$/, '')}/lab?try=${experiment}` } }], ...playRow] },
      });
    } else if (command === '/start') {
      const code = message.text!.split(/\s+/)[1]?.match(/^f_([\w-]+)$/)?.[1];
      const invite = code ? `\n\n${acceptInvite(id, name, code)}` : '';
      friends.remember(id, name);
      reminders.setEnabled(id, true);
      await send(id, `Привет! Это симулятор растений: сажайте, поливайте и собирайте урожай. Игра для взрослых, 18+.${invite}\n\nЯ напишу, когда урожай созреет. Ночью не беспокою.`);
    } else if (command === '/on' || command === '/off') {
      await send(id, setReminders(id, command === '/on'), command === '/on');
    } else if (command === '/stats' && id === ownerId && describeStats) {
      await call('sendMessage', { chat_id: id, text: describeStats() });
    } else if (command === '/id') {
      await call('sendMessage', { chat_id: id, text: `Ваш номер в Telegram: ${id}` });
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
  let botId = 0;
  const getStatus = async (channel: string, userId: number) =>
    call<{ status: string; is_member?: boolean }>('getChatMember', { chat_id: `@${channel}`, user_id: userId });

  let channels: Channel[] = [];
  let problems = '';
  /** Показываем в игре только те каналы, где бот – администратор: иначе подписку не проверить */
  const checkChannels = async () => {
    const found: Channel[] = [];
    const failed: string[] = [];
    for (const name of channelNames) {
      try {
        const { title } = await call<{ title: string }>('getChat', { chat_id: `@${name}` });
        if ((await getStatus(name, botId)).status === 'administrator') found.push({ name, title });
        else failed.push(`@${name}: сделайте бота администратором`);
      } catch (error) {
        const known = channels.find((c) => c.name === name);
        // Обрыв связи – не повод прятать задание
        if (known && !(error instanceof TelegramError)) found.push(known);
        else failed.push(`@${name}: ${describeError(error)}`);
      }
    }
    channels = found;
    if (failed.join() !== problems) {
      problems = failed.join();
      if (problems) console.warn(`Задание с каналом скрыто. ${failed.join('; ')}`);
    }
  };

  const setUp = async () => {
    ({ username, id: botId } = await call<{ username: string; id: number }>('getMe'));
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

  /** Предупреждает о непогоде тех, кто попросил об этом в игре */
  const warn = async () => {
    for (const { playerId, kind } of reminders.takeStorms()) {
      try {
        await send(playerId, STORM_TEXT[kind]);
      } catch (error) {
        if (error instanceof TelegramError && (error.code === 403 || error.code === 400)) reminders.setEnabled(playerId, false);
      }
      if (!signal.aborted) await pause(SEND_PAUSE_MS);
    }
  };

  const remindLoop = async () => {
    while (!signal.aborted) {
      await remind();
      await warn();
      await pause(REMIND_EVERY_MS);
    }
  };

  const channelLoop = async () => {
    while (!signal.aborted && channelNames.length) {
      if (botId) await checkChannels();
      await pause(botId ? CHECK_CHANNELS_EVERY_MS : RETRY_MS);
    }
  };

  let work: Promise<unknown> = Promise.resolve();
  return {
    start() {
      work = Promise.all([poll(), remindLoop(), channelLoop()]);
    },
    async stop() {
      stopping.abort();
      await work;
    },
    remind,
    warn,
    checkChannels,
    getChannels: () => channels,
    /** Спрашивает Telegram, подписан ли игрок. Если ответа нет, бросает ошибку */
    async isSubscribed(channel: string, playerId: number): Promise<boolean> {
      const { status, is_member } = await getStatus(channel, playerId);
      return ['creator', 'administrator', 'member'].includes(status) || (status === 'restricted' && is_member === true);
    },
    getInviteUrl: (code: string) => (username ? `https://t.me/${username}?start=f_${code}` : null),
  };
};
