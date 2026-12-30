import type { DatabaseSync } from 'node:sqlite';

const MAX_ADS = 50;
/** Частота показа больше не бывает */
const MAX_COUNTED = 20;
const MAX_IMAGE_BYTES = 300 * 1024;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Объявление, как его видит игрок */
export interface Ad {
  id: number;
  title: string;
  text: string;
  /** Надпись на кнопке */
  button: string;
  url: string;
  position: 'top' | 'bottom';
  /** Кто рекламирует и номер регистрации, если он нужен */
  legal: string;
  /** Меняется вместе с картинкой, 0 – картинки нет */
  imageVersion: number;
}

export interface ManagedAd extends Ad {
  active: boolean;
  /** Последний день показа ГГГГ-ММ-ДД или null */
  until: string | null;
  shows: number;
  clicks: number;
  weekShows: number;
  weekClicks: number;
}

export interface AdInput extends Omit<Ad, 'id' | 'imageVersion'> {
  active: boolean;
  until: string | null;
  /** Новая картинка, null – убрать, без поля – оставить прежнюю */
  image?: Image | null;
}

/** Как часто игроки видят рекламу */
export interface AdSchedule {
  /** Пауза между любыми двумя показами */
  pauseMinutes: number;
  /** Сколько раз в день игрок видит одно объявление */
  dailyLimit: number;
}

const DEFAULT_SCHEDULE: AdSchedule = { pauseMinutes: 10, dailyLimit: 3 };

interface Image {
  type: string;
  data: Buffer;
}

const isText = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' && value.trim().length >= min && value.length <= max;

const isUrl = (value: unknown): value is string => {
  if (!isText(value, 1, 500)) return false;
  try {
    const url = new URL(value);
    // Логин в адресе помогает выдать чужой сайт за свой
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
};

const isDay = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) && !Number.isNaN(Date.parse(value)) && dayOf(Date.parse(value)) === value;

/** Тип определяем по содержимому, а не по словам браузера. SVG не берём: в нём может быть программа */
const parseImage = (value: unknown): Image | null => {
  const base64 = typeof value === 'string' ? /^data:image\/[a-z]+;base64,([A-Za-z0-9+/]+=*)$/.exec(value)?.[1] : undefined;
  if (!base64) return null;
  const data = Buffer.from(base64, 'base64');
  if (data.length > MAX_IMAGE_BYTES) return null;
  const starts = (hex: string) => data.subarray(0, hex.length / 2).toString('hex') === hex;
  if (starts('ffd8ff')) return { type: 'image/jpeg', data };
  if (starts('89504e470d0a1a0a')) return { type: 'image/png', data };
  if (starts('52494646') && data.subarray(8, 12).toString('latin1') === 'WEBP') return { type: 'image/webp', data };
  return null;
};

const isWhole = (value: unknown, min: number, max: number): value is number => Number.isInteger(value) && Number(value) >= min && Number(value) <= max;

/** Проверяет частоту показа. null – числа неверные */
export const parseSchedule = (body: any): AdSchedule | null => {
  const { pauseMinutes, dailyLimit } = body ?? {};
  return isWhole(pauseMinutes, 1, 24 * 60) && isWhole(dailyLimit, 1, 20) ? { pauseMinutes, dailyLimit } : null;
};

/** Проверяет форму владельца. null – что-то заполнено неверно */
export const parseAd = (body: any): AdInput | null => {
  const { title, text, button, url, position, legal, active, until, image } = body ?? {};
  if (!isText(title, 1, 60) || !isText(text, 0, 140) || !isText(button, 1, 24) || !isText(legal, 0, 200) || !isUrl(url)) return null;
  if ((position !== 'top' && position !== 'bottom') || typeof active !== 'boolean' || (until !== null && !isDay(until))) return null;
  const input: AdInput = { title: title.trim(), text: text.trim(), button: button.trim(), url, position, legal: legal.trim(), active, until };
  if (image === undefined) return input;
  const picture = image === null ? null : parseImage(image);
  return image !== null && !picture ? null : { ...input, image: picture };
};

export const createAds = (db: DatabaseSync) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      text TEXT NOT NULL,
      button TEXT NOT NULL,
      url TEXT NOT NULL,
      position TEXT NOT NULL,
      legal TEXT NOT NULL,
      active INTEGER NOT NULL,
      until TEXT,
      image BLOB,
      image_type TEXT,
      image_version INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    -- Только общие числа: кто именно видел рекламу, сервер не записывает
    CREATE TABLE IF NOT EXISTS ad_stats (
      ad_id INTEGER NOT NULL,
      day TEXT NOT NULL,
      shows INTEGER NOT NULL,
      clicks INTEGER NOT NULL,
      PRIMARY KEY (ad_id, day)
    ) STRICT;
    -- Одна строка на всю игру. Пока владелец ничего не менял, её нет
    CREATE TABLE IF NOT EXISTS ad_schedule (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      pause_minutes INTEGER NOT NULL,
      daily_limit INTEGER NOT NULL
    ) STRICT;
  `);
  const FIELDS = 'id, title, text, button, url, position, legal, image_version AS imageVersion';
  const CURRENT = 'active = 1 AND (until IS NULL OR until >= ?)';
  const listCurrent = db.prepare(`SELECT ${FIELDS} FROM ads WHERE ${CURRENT} ORDER BY id`);
  const listAll = db.prepare(`
    SELECT ${FIELDS}, active, until,
      (SELECT coalesce(sum(shows), 0) FROM ad_stats WHERE ad_id = id) AS shows,
      (SELECT coalesce(sum(clicks), 0) FROM ad_stats WHERE ad_id = id) AS clicks,
      (SELECT coalesce(sum(shows), 0) FROM ad_stats WHERE ad_id = id AND day >= :week) AS weekShows,
      (SELECT coalesce(sum(clicks), 0) FROM ad_stats WHERE ad_id = id AND day >= :week) AS weekClicks
    FROM ads ORDER BY id DESC
  `);
  const count = db.prepare('SELECT count(*) AS n FROM ads');
  const insert = db.prepare('INSERT INTO ads (title, text, button, url, position, legal, active, until) VALUES (:title, :text, :button, :url, :position, :legal, :active, :until)');
  const update = db.prepare('UPDATE ads SET title = :title, text = :text, button = :button, url = :url, position = :position, legal = :legal, active = :active, until = :until WHERE id = :id');
  const setImage = db.prepare('UPDATE ads SET image = ?, image_type = ?, image_version = ? WHERE id = ?');
  const getImage = db.prepare('SELECT image, image_type FROM ads WHERE id = ? AND image IS NOT NULL');
  const remove = db.prepare('DELETE FROM ads WHERE id = ?');
  const removeStats = db.prepare('DELETE FROM ad_stats WHERE ad_id = ?');
  const addStat = db.prepare(`
    INSERT INTO ad_stats SELECT id, :day, :shows, :clicks FROM ads WHERE id = :id AND active = 1
    ON CONFLICT DO UPDATE SET shows = shows + :shows, clicks = clicks + :clicks
  `);
  /** Сколько раз сегодня посчитан каждый игрок. Хранится только в памяти: кто видел рекламу, сервер не записывает */
  let counted = { day: '', times: new Map<string, number>() };
  const getSchedule = db.prepare('SELECT pause_minutes AS pauseMinutes, daily_limit AS dailyLimit FROM ad_schedule');
  const setSchedule = db.prepare('INSERT OR REPLACE INTO ad_schedule VALUES (1, :pauseMinutes, :dailyLimit)');

  return {
    getSchedule: (): AdSchedule => {
      const row = getSchedule.get() as unknown as AdSchedule | undefined;
      return row ? { ...row } : DEFAULT_SCHEDULE;
    },

    setSchedule({ pauseMinutes, dailyLimit }: AdSchedule) {
      setSchedule.run({ pauseMinutes, dailyLimit });
    },

    /** Объявления, которые сейчас показываются игрокам */
    listCurrent: (nowMs = Date.now()) => listCurrent.all(dayOf(nowMs)) as unknown as Ad[],

    listAll: (nowMs = Date.now()): ManagedAd[] =>
      listAll.all({ week: dayOf(nowMs - 6 * 24 * 3600 * 1000) }).map((row) => ({ ...row, active: row.active === 1 }) as unknown as ManagedAd),

    /** Создаёт объявление (id = null) или меняет его. false – такого нет или объявлений слишком много */
    save(id: number | null, { image, active, ...fields }: AdInput, nowMs = Date.now()): boolean {
      const values = { ...fields, active: Number(active) };
      if (id === null) {
        if (Number(count.get()!.n) >= MAX_ADS) return false;
        id = Number(insert.run(values).lastInsertRowid);
      } else if (!update.run({ ...values, id }).changes) {
        return false;
      }
      if (image !== undefined) setImage.run(image?.data ?? null, image?.type ?? null, image ? nowMs : 0, id);
      return true;
    },

    remove(id: number): boolean {
      removeStats.run(id);
      return remove.run(id).changes > 0;
    },

    getImage(id: number): Image | null {
      const row = getImage.get(id);
      return row ? { type: String(row.image_type), data: Buffer.from(row.image as Uint8Array) } : null;
    },

    /** Больше, чем игрок может увидеть за день, не считаем: иначе показы и нажатия легко накрутить */
    count(id: number, event: 'show' | 'click', playerId: number, nowMs = Date.now()) {
      const day = dayOf(nowMs);
      if (counted.day !== day) counted = { day, times: new Map() };
      const key = `${playerId}:${id}:${event}`;
      const times = (counted.times.get(key) ?? 0) + 1;
      if (times > MAX_COUNTED) return;
      counted.times.set(key, times);
      addStat.run({ id, day: dayOf(nowMs), shows: Number(event === 'show'), clicks: Number(event === 'click') });
    },
  };
};

export type Ads = ReturnType<typeof createAds>;
