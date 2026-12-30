import { createHmac, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createTraces } from './traces.ts';

const DAY_MS = 24 * 3600 * 1000;
const WEEK_MS = 7 * DAY_MS;
/** Неделя начинается в понедельник в полночь по Гринвичу. Первый день счёта времени был четвергом */
const MONDAY_SHIFT_MS = 3 * DAY_MS;
/** Номер недели с понедельника. Одинаковый для всех, по Гринвичу */
export const weekOf = (ms: number) => Math.floor((ms + MONDAY_SHIFT_MS) / WEEK_MS);
const endOf = (week: number) => (week + 1) * WEEK_MS - MONDAY_SHIFT_MS;

export const ATTEMPTS = 7;
const TOP_SIZE = 10;
const PLACE_COINS = [3000, 2000, 1000];
/** Всем остальным, кто сделал хотя бы один отжим */
const JOIN_COINS = 200;
/** Старые попытки больше никому не нужны, призы хранятся отдельно */
const KEEP_WEEKS = 4;

/** Сорта и сырьё сменяются по кругу. Номера сортов должны быть в игре */
const STRAINS = [
  'weed-og-kush', 'weed-blue-dream', 'weed-gorilla-glue', 'weed-amnesia-haze', 'weed-black-domina', 'weed-skunk-auto',
  'weed-purple-auto', 'weed-amnesia-xxl-auto', 'weed-gelato-auto', 'weed-blueberry-auto', 'weed-strawberry-banana-auto',
];
const KINDS = ['flower', 'sift', 'hash', 'live'] as const;
type Kind = (typeof KINDS)[number];
const MICRONS = [25, 50, 75, 120];
/** Те же пределы, что у ползунков в игре */
const LIMITS = { temperature: [60, 120], seconds: [30, 240], tons: [0.5, 6] } as const;

/** Порция, середина и разброс лучших настроек для каждого сырья. Давление близко к игровому */
const RAW: Record<Kind, { grams: number; temperature: number; seconds: number; tons: number; microns: number[] }> = {
  flower: { grams: 10, temperature: 90, seconds: 115, tons: 2.7, microns: [75, 120] },
  sift: { grams: 5, temperature: 84, seconds: 90, tons: 2.5, microns: [25, 50] },
  hash: { grams: 5, temperature: 80, seconds: 85, tons: 2.5, microns: [25, 50] },
  live: { grams: 5, temperature: 76, seconds: 75, tons: 2.5, microns: [25, 50] },
};
const SPREAD = { temperature: 14, seconds: 45, tons: 1.2 };

export interface ContestSettings {
  temperature: number;
  seconds: number;
  tons: number;
  micron: number;
}
export type ContestTip = 'cold' | 'hot' | 'short' | 'long' | 'weak' | 'strong' | 'fine' | 'coarse' | null;
export interface ContestAttempt extends ContestSettings {
  quality: number;
  /** Самая большая ошибка. null – всё хорошо */
  tip: ContestTip;
}

const isWithin = (value: unknown, [min, max]: readonly [number, number]): value is number =>
  typeof value === 'number' && value >= min && value <= max;

export const parseSettings = (value: any): ContestSettings | null => {
  const { temperature, seconds, tons, micron } = value ?? {};
  if (!isWithin(temperature, LIMITS.temperature) || !isWithin(seconds, LIMITS.seconds) || !isWithin(tons, LIMITS.tons) || !MICRONS.includes(micron)) return null;
  if (!Number.isInteger(temperature) || !Number.isInteger(seconds)) return null;
  return { temperature, seconds, tons: Math.round(tons * 10) / 10, micron };
};

const describeWeek = (week: number) => ({ strainId: STRAINS[week % STRAINS.length], kind: KINDS[week % KINDS.length] });

/** Лучшие настройки. У каждого игрока своя партия, поэтому подсмотреть ответ у другого нельзя */
const getSpot = (secret: string, playerId: number, kind: Kind): ContestSettings => {
  const digest = createHmac('sha256', secret).update(String(playerId)).digest();
  const part = (index: number) => digest.readUInt32BE(index * 4) / 0x1_0000_0000;
  const raw = RAW[kind];
  const pick = (key: keyof typeof SPREAD, index: number) => raw[key] + (part(index) * 2 - 1) * SPREAD[key];
  return {
    temperature: Math.round(pick('temperature', 0)),
    seconds: Math.round(pick('seconds', 1) / 5) * 5,
    tons: Math.round(pick('tons', 2) * 10) / 10,
    micron: raw.microns[Math.floor(part(3) * raw.microns.length)],
  };
};

/** Даже небольшой промах заметен, иначе у многих было бы одинаковое качество */
const lossOf = (miss: number) => Math.min(0.9, Math.abs(miss) * 0.25 + miss * miss);

export const judge = (settings: ContestSettings, spot: ContestSettings): { quality: number; tip: ContestTip } => {
  const misses = {
    heat: (settings.temperature - spot.temperature) / 32,
    time: (settings.seconds - spot.seconds) / 130,
    force: (settings.tons - spot.tons) / 3.2,
    mesh: (MICRONS.indexOf(settings.micron) - MICRONS.indexOf(spot.micron)) * 0.25,
  };
  const TIPS: [number, ContestTip, ContestTip][] = [
    [misses.heat, 'cold', 'hot'], [misses.time, 'short', 'long'], [misses.force, 'weak', 'strong'], [misses.mesh, 'fine', 'coarse'],
  ];
  const share = TIPS.reduce((product, [miss]) => product * (1 - lossOf(miss)), 1);
  const [worst, low, high] = TIPS.reduce((a, b) => (Math.abs(b[0]) > Math.abs(a[0]) ? b : a));
  return { quality: Math.round(share * 1000) / 10, tip: worst === 0 ? null : worst < 0 ? low : high };
};

/** Недельный турнир: сырьё у всех одинаково хорошее, а качество отжима считает сервер. Вызывается после createFriends */
export const createContest = (db: DatabaseSync, traces = createTraces(db)) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS contest_weeks (
      week INTEGER PRIMARY KEY,
      -- Из него получаются лучшие настройки каждого игрока, поэтому наружу он не выходит
      secret TEXT NOT NULL,
      closed INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS contest_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      week INTEGER NOT NULL,
      player_id INTEGER NOT NULL,
      number INTEGER NOT NULL,
      temperature INTEGER NOT NULL,
      seconds INTEGER NOT NULL,
      tons REAL NOT NULL,
      micron INTEGER NOT NULL,
      quality REAL NOT NULL,
      tip TEXT,
      UNIQUE (week, player_id, number)
    ) STRICT;
    -- Игроки, которые не хотят показывать имя в таблице
    CREATE TABLE IF NOT EXISTS hidden_names (player_id INTEGER PRIMARY KEY) STRICT;
  `);
  const addWeek = db.prepare('INSERT INTO contest_weeks (week, secret) VALUES (?, ?) ON CONFLICT DO NOTHING');
  const getWeek = db.prepare('SELECT secret FROM contest_weeks WHERE week = ?');
  const openWeeks = db.prepare('SELECT week FROM contest_weeks WHERE week < ? AND closed = 0 ORDER BY week');
  const closeWeek = db.prepare('UPDATE contest_weeks SET closed = 1 WHERE week = ?');
  const forget = db.prepare('DELETE FROM contest_attempts WHERE week < ?');
  const listAttempts = db.prepare('SELECT temperature, seconds, tons, micron, quality, tip FROM contest_attempts WHERE week = ? AND player_id = ? ORDER BY number');
  const addAttempt = db.prepare(
    'INSERT INTO contest_attempts (week, player_id, number, temperature, seconds, tons, micron, quality, tip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  // Лучший отжим игрока. При равном качестве выше тот, кому хватило меньше попыток, потом тот, кто успел раньше
  const rank = db.prepare(`
    WITH best AS (
      SELECT player_id, quality, number, id, row_number() OVER (PARTITION BY player_id ORDER BY quality DESC, number) AS n
      FROM contest_attempts WHERE week = ?
    )
    SELECT b.player_id, b.quality, b.number, iif(h.player_id IS NULL, coalesce(p.name, 'Игрок'), NULL) AS name
    FROM best b LEFT JOIN players p USING (player_id) LEFT JOIN hidden_names h USING (player_id)
    WHERE b.n = 1 ORDER BY b.quality DESC, b.number, b.id
  `);
  const addGift = db.prepare('INSERT INTO gifts (player_id, friend_id, kind, coins) VALUES (?, 0, ?, ?) ON CONFLICT DO NOTHING');
  const listPrizes = db.prepare("SELECT id, kind, coins FROM gifts WHERE player_id = ? AND kind LIKE 'contest:%' ORDER BY id DESC LIMIT 10");
  const isHidden = db.prepare('SELECT 1 FROM hidden_names WHERE player_id = ?');
  const hide = db.prepare('INSERT INTO hidden_names VALUES (?) ON CONFLICT DO NOTHING');
  const unhide = db.prepare('DELETE FROM hidden_names WHERE player_id = ?');

  /** Раздаёт призы за прошедшие недели. Делается при первом обращении в новой неделе */
  const settle = (week: number) => {
    const finished = openWeeks.all(week);
    if (!finished.length) return;
    db.exec('BEGIN');
    try {
      for (const row of finished) {
        rank.all(row.week!).forEach((player, index) => {
          addGift.run(player.player_id!, `contest:${row.week}:${index + 1}`, PLACE_COINS[index] ?? JOIN_COINS);
        });
        closeWeek.run(row.week!);
      }
      forget.run(week - KEEP_WEEKS);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  /** Попытки, потраченные на этой неделе до удаления данных */
  const getSpent = (week: number, playerId: number, nowMs: number) => {
    const trace = traces.get(playerId, nowMs);
    return trace?.week === week ? trace.attempts : 0;
  };
  const attemptsOf = (week: number, playerId: number) => listAttempts.all(week, playerId) as unknown as ContestAttempt[];

  return {
    describe(playerId: number, nowMs = Date.now()) {
      const week = weekOf(nowMs);
      settle(week);
      const { strainId, kind } = describeWeek(week);
      const attempts = attemptsOf(week, playerId);
      const table = rank.all(week).map((row, index) => ({
        place: index + 1,
        name: row.name === null ? null : String(row.name),
        quality: Number(row.quality),
        attempts: Number(row.number),
        isMe: Number(row.player_id) === playerId,
      }));
      return {
        endsAt: endOf(week),
        strainId,
        kind,
        grams: RAW[kind].grams,
        attemptsLeft: Math.max(0, ATTEMPTS - attempts.length - getSpent(week, playerId, nowMs)),
        attempts: attempts.map((a) => ({ ...a })),
        players: table.length,
        // Номера других игроков в Telegram наружу не выходят
        top: table.slice(0, TOP_SIZE),
        me: table.find((row) => row.isMe) ?? null,
        isHidden: !!isHidden.get(playerId),
        placeCoins: PLACE_COINS,
        joinCoins: JOIN_COINS,
        prizes: listPrizes.all(playerId).map((row) => ({ giftId: Number(row.id), place: Number(String(row.kind).split(':')[2]), coins: Number(row.coins) })),
      };
    },

    /** false – попытки кончились */
    press(playerId: number, settings: ContestSettings, nowMs = Date.now()): boolean {
      const week = weekOf(nowMs);
      settle(week);
      const attempts = attemptsOf(week, playerId);
      // Ответ мог не дойти до игрока. Повтор тех же настроек попытку не тратит
      const { temperature, seconds, tons, micron } = settings;
      if (attempts.some((a) => a.temperature === temperature && a.seconds === seconds && a.tons === tons && a.micron === micron)) return true;
      const spent = attempts.length + getSpent(week, playerId, nowMs);
      if (spent >= ATTEMPTS) return false;
      addWeek.run(week, randomBytes(24).toString('hex'));
      const { quality, tip } = judge(settings, getSpot(String(getWeek.get(week)!.secret), playerId, describeWeek(week).kind));
      addAttempt.run(week, playerId, spent + 1, temperature, seconds, tons, micron, quality, tip);
      return true;
    },

    setHidden: (playerId: number, hidden: boolean) => void (hidden ? hide : unhide).run(playerId),
  };
};

export type Contest = ReturnType<typeof createContest>;
