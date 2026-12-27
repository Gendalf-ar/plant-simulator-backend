import type { DatabaseSync } from 'node:sqlite';

/** Награда за подписку на каждый канал, кроме первого. Даётся один раз */
const CHANNEL_COINS = 300;

export interface Channel {
  /** Имя канала без @ */
  name: string;
  title: string;
}

export interface ChannelTask extends Channel {
  coins: number;
  /** За первый канал игра вместо монет даёт набор новичка */
  hasKit: boolean;
  /** Номер подарка или null, если подписка ещё не подтверждена */
  giftId: number | null;
}

/** Каналы из настройки CHANNELS: «@garden, https://t.me/flowers» */
export const parseChannels = (text: string): string[] => {
  const names = text.split(',').map((part) => part.trim().replace(/^(?:https?:\/\/)?t\.me\/|^@/i, '')).filter(Boolean);
  const bad = names.filter((name) => !/^[a-z]\w{3,31}$/i.test(name));
  if (bad.length) console.warn(`CHANNELS: не похоже на имя открытого канала: ${bad.join(', ')}`);
  return [...new Set(names.filter((name) => !bad.includes(name)))];
};

/** Награды за подписку. Вызывается после createFriends: подарки лежат в общей таблице */
export const createChannelRewards = (db: DatabaseSync) => {
  const kindOf = (name: string) => `channel:${name.toLowerCase()}`;
  const find = db.prepare('SELECT id FROM gifts WHERE player_id = ? AND friend_id = 0 AND kind = ?');
  const add = db.prepare('INSERT INTO gifts (player_id, friend_id, kind, coins) VALUES (?, 0, ?, ?) ON CONFLICT DO NOTHING');

  return {
    list: (playerId: number, channels: Channel[]): ChannelTask[] =>
      channels.map((channel, i) => {
        const row = find.get(playerId, kindOf(channel.name));
        return { ...channel, coins: i === 0 ? 0 : CHANNEL_COINS, hasKit: i === 0, giftId: row ? Number(row.id) : null };
      }),

    reward: (playerId: number, name: string) => void add.run(playerId, kindOf(name), CHANNEL_COINS),
  };
};

export type ChannelRewards = ReturnType<typeof createChannelRewards>;
