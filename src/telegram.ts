import { createHmac, timingSafeEqual } from 'node:crypto';

/** Сколько действуют данные входа: Telegram выдаёт новые при каждом открытии игры */
const MAX_AGE_SECONDS = 24 * 3600;
/** Допуск на неточные часы сервера */
const CLOCK_SKEW_SECONDS = 300;

const sign = (params: URLSearchParams, botToken: string): Buffer => {
  const checkString = [...params]
    .filter(([key]) => key !== 'hash')
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  return createHmac('sha256', secret).update(checkString).digest();
};

export interface TelegramUser {
  id: number;
  name: string;
}

/** Имя из Telegram, пригодное для показа другим игрокам */
export const cleanName = (name: unknown): string =>
  (typeof name === 'string' ? name.replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 40) : '') || 'Игрок';

/**
 * Проверяет подпись initData и возвращает игрока или null.
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export const verifyInitData = (initData: string, botToken: string, nowMs = Date.now()): TelegramUser | null => {
  const params = new URLSearchParams(initData);
  const hash = params.get('hash') ?? '';
  if (!/^[0-9a-f]{64}$/i.test(hash)) return null;
  if (!timingSafeEqual(Buffer.from(hash, 'hex'), sign(params, botToken))) return null;

  const age = nowMs / 1000 - Number(params.get('auth_date'));
  if (!(age <= MAX_AGE_SECONDS && age >= -CLOCK_SKEW_SECONDS)) return null;

  try {
    const user = JSON.parse(params.get('user') ?? '');
    return Number.isSafeInteger(user?.id) && user.id > 0 ? { id: user.id, name: cleanName(user.first_name) } : null;
  } catch {
    return null;
  }
};

/** Подписывает данные входа так же, как Telegram. Нужно для тестов и запуска на своём компьютере */
export const createInitData = (user: { id: number; first_name: string }, botToken: string, nowMs = Date.now()): string => {
  const params = new URLSearchParams({ auth_date: String(Math.floor(nowMs / 1000)), user: JSON.stringify(user) });
  params.set('hash', sign(params, botToken).toString('hex'));
  return params.toString();
};
