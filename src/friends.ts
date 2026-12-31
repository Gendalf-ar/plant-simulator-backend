import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createHelps } from './helps.ts';
import { createTips } from './tips.ts';
import { createTraces } from './traces.ts';

/** Новому игроку, который пришёл по приглашению */
const WELCOME_COINS = 100;
/** Пригласившему, когда друг соберёт первый урожай */
const INVITE_COINS = 100;
/** За скольких друзей дарим монеты. Без предела их накрутили бы пустыми аккаунтами */
const MAX_INVITE_GIFTS = 20;
const MAX_FRIENDS = 100;

export interface Friend {
  /** Номер дружбы. Telegram-номер друга игроку не показываем */
  id: number;
  name: string;
  /** null – друг ещё не заходил в игру */
  level: number | null;
  harvests: number;
  plants: number;
  /** Скольким растениям плохо */
  sick: number;
  /** Когда сад друга можно полить снова. null – уже можно */
  nextHelpAt: number | null;
}

export interface Gift {
  id: number;
  kind: 'welcome' | 'invite';
  coins: number;
  friendName: string;
}

export type InviteResult =
  | { status: 'friends' | 'already'; name: string; isNew: boolean }
  | { status: 'self' | 'unknown' | 'full' };

const toNumber = (value: unknown): number => {
  const number = Math.floor(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};

export const createFriends = (db: DatabaseSync, traces = createTraces(db)) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS players (
      player_id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      invite_code TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS friendships (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inviter_id INTEGER NOT NULL,
      friend_id INTEGER NOT NULL,
      -- 1, пока пригласивший ждёт подарка за первый урожай друга
      gift_pending INTEGER NOT NULL,
      UNIQUE (inviter_id, friend_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS friendships_by_friend ON friendships (friend_id);
    -- Какие подарки уже взяты, помнит само сохранение игры: так монеты не потеряются и не придут дважды
    CREATE TABLE IF NOT EXISTS gifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      player_id INTEGER NOT NULL,
      friend_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      coins INTEGER NOT NULL,
      UNIQUE (player_id, friend_id, kind)
    ) STRICT;
  `);
  const upsertPlayer = db.prepare(
    'INSERT INTO players VALUES (?, ?, ?) ON CONFLICT (player_id) DO UPDATE SET name = excluded.name WHERE name <> excluded.name'
  );
  const codeOf = db.prepare('SELECT invite_code FROM players WHERE player_id = ?');
  const nameOf = db.prepare('SELECT name FROM players WHERE player_id = ?');
  const byCode = db.prepare('SELECT player_id, name FROM players WHERE invite_code = ?');
  const isKnown = db.prepare(
    'SELECT 1 FROM saves WHERE player_id = :id UNION ALL SELECT 1 FROM players WHERE player_id = :id LIMIT 1'
  );
  const findPair = db.prepare(
    'SELECT 1 FROM friendships WHERE (inviter_id = :a AND friend_id = :b) OR (inviter_id = :b AND friend_id = :a)'
  );
  const countFriends = db.prepare('SELECT count(*) AS n FROM friendships WHERE inviter_id = :id OR friend_id = :id');
  const addPair = db.prepare('INSERT INTO friendships (inviter_id, friend_id, gift_pending) VALUES (?, ?, ?)');
  const removePair = db.prepare('DELETE FROM friendships WHERE id = :pair AND (inviter_id = :id OR friend_id = :id)');
  const listFriends = db.prepare(`
    SELECT f.id, p.name, p.player_id, s.player_id IS NOT NULL AS plays,
      json_extract(s.data, '$.game.state.profile.level') AS level,
      json_extract(s.data, '$.game.state.profile.totalHarvests') AS harvests,
      json_array_length(s.data, '$.plants.state.plants') + coalesce(json_array_length(s.data, '$.plants.state.parked'), 0) AS plants,
      (SELECT count(*) FROM (
        SELECT value FROM json_each(s.data, '$.plants.state.plants') UNION ALL SELECT value FROM json_each(s.data, '$.plants.state.parked')
      ) WHERE json_array_length(value, '$.troubles') > 0) AS sick
    FROM friendships f
    JOIN players p ON p.player_id = iif(f.inviter_id = :id, f.friend_id, f.inviter_id)
    LEFT JOIN real_saves s ON s.player_id = p.player_id
    WHERE f.inviter_id = :id OR f.friend_id = :id
    ORDER BY f.id
  `);
  const takePending = db.prepare('UPDATE friendships SET gift_pending = 0 WHERE friend_id = ? AND gift_pending = 1 RETURNING inviter_id');
  const countInviteGifts = db.prepare("SELECT count(*) AS n FROM gifts WHERE player_id = ? AND kind = 'invite'");
  const addGift = db.prepare('INSERT INTO gifts (player_id, friend_id, kind, coins) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING');
  const listGifts = db.prepare(
    "SELECT g.id, g.kind, g.coins, coalesce(p.name, 'Игрок') AS name FROM gifts g LEFT JOIN players p ON p.player_id = g.friend_id WHERE g.player_id = ? AND g.kind IN ('welcome', 'invite') ORDER BY g.id"
  );

  const helps = createHelps(db);
  const tips = createTips(db);
  const friendOf = db.prepare(`
    SELECT iif(f.inviter_id = :id, f.friend_id, f.inviter_id) AS player_id, p.name FROM friendships f
    JOIN players p ON p.player_id = iif(f.inviter_id = :id, f.friend_id, f.inviter_id)
    WHERE f.id = :pair AND :id IN (f.inviter_id, f.friend_id)
  `);

  /** Запоминает имя игрока, чтобы его видели друзья */
  const remember = (playerId: number, name: string) => {
    upsertPlayer.run(playerId, name, randomBytes(9).toString('base64url'));
  };

  return {
    remember,
    helps,
    tips,

    /** Имя игрока для отчётов владельца */
    getName: (playerId: number): string => String(nameOf.get(playerId)?.name ?? 'Игрок'),

    /** Друг по номеру дружбы. null, если такой дружбы у игрока нет */
    getFriend: (playerId: number, friendshipId: number): { playerId: number; name: string } | null => {
      const row = friendOf.get({ id: playerId, pair: friendshipId });
      return row ? { playerId: Number(row.player_id), name: String(row.name) } : null;
    },

    getInviteCode: (playerId: number): string | null => {
      const row = codeOf.get(playerId);
      return row ? String(row.invite_code) : null;
    },

    /** Игрок открыл приглашение. Код вызывается до remember, иначе новичок уже не новичок */
    accept(playerId: number, playerName: string, code: string): InviteResult {
      const inviter = byCode.get(code);
      if (!inviter) return { status: 'unknown' };
      const inviterId = Number(inviter.player_id);
      if (inviterId === playerId) return { status: 'self' };
      const name = String(inviter.name);
      // Кто недавно удалил свои данные, тот не новичок
      const isNew = !isKnown.get({ id: playerId }) && !traces.get(playerId);
      if (findPair.get({ a: inviterId, b: playerId })) return { status: 'already', name, isNew };
      for (const id of [inviterId, playerId]) {
        if (Number(countFriends.get({ id })!.n) >= MAX_FRIENDS) return { status: 'full' };
      }

      db.exec('BEGIN');
      try {
        remember(playerId, playerName);
        addPair.run(inviterId, playerId, Number(isNew));
        if (isNew) addGift.run(playerId, inviterId, 'welcome', WELCOME_COINS);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return { status: 'friends', name, isNew };
    },

    /** Друг собрал урожай: пора подарить монеты тому, кто его пригласил */
    rewardInviter(friendId: number) {
      for (const row of takePending.all(friendId)) {
        const inviterId = Number(row.inviter_id);
        if (Number(countInviteGifts.get(inviterId)!.n) < MAX_INVITE_GIFTS) {
          addGift.run(inviterId, friendId, 'invite', INVITE_COINS);
        }
      }
    },

    list: (playerId: number): Friend[] =>
      listFriends.all({ id: playerId }).map((row) => ({
        id: Number(row.id),
        name: String(row.name),
        // Числа пришли из чужого сохранения, поэтому приводим их к обычным
        level: row.plays ? Math.max(1, toNumber(row.level)) : null,
        harvests: toNumber(row.harvests),
        plants: toNumber(row.plants),
        sick: toNumber(row.sick),
        nextHelpAt: helps.getNextAt(playerId, Number(row.player_id)),
      })),

    listGifts: (playerId: number): Gift[] =>
      listGifts.all(playerId).map((row) => ({
        id: Number(row.id),
        kind: row.kind as Gift['kind'],
        coins: Number(row.coins),
        friendName: String(row.name),
      })),

    remove: (playerId: number, friendshipId: number): boolean =>
      removePair.run({ pair: friendshipId, id: playerId }).changes > 0,
  };
};

export type Friends = ReturnType<typeof createFriends>;
