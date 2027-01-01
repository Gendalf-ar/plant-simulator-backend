import { createAds } from './ads.ts';
import { createApp } from './app.ts';
import { createBot } from './bot.ts';
import { createChannelRewards, parseChannels } from './channels.ts';
import { createContest } from './contest.ts';
import { openDatabase } from './database.ts';
import { createDevMode } from './devMode.ts';
import { createFairness } from './fairness.ts';
import { createFriends } from './friends.ts';
import { createJournal } from './journal.ts';
import { createMarket } from './market.ts';
import { createPlayerGardens } from './playerGardens.ts';
import { createPlayerRemoval } from './players.ts';
import { createRarity } from './rarity.ts';
import { createWheel } from './wheel.ts';
import { createReminders } from './reminders.ts';
import { createSaves } from './saves.ts';
import { createStats } from './stats.ts';
import { createTraces } from './traces.ts';

const { BOT_TOKEN, PORT = '3000', HOST = '127.0.0.1', DB_FILE = 'data/game.db', STATIC_DIR, GAME_URL, ALLOWED_ORIGINS = '', CHANNELS = '', OWNER_ID = '' } = process.env;

if (!BOT_TOKEN) {
  console.error('Не задан BOT_TOKEN. Скопируйте .env.example в .env и впишите токен от @BotFather');
  process.exit(1);
}

// Telegram открывает игры только по https
const gameUrl = GAME_URL?.startsWith('https://') ? GAME_URL : undefined;
if (!gameUrl) console.warn('GAME_URL не задан или начинается не с https://. Бот будет работать без кнопки «Играть»');

const db = openDatabase(DB_FILE);
const saves = createSaves(db);
const reminders = createReminders(db);
const traces = createTraces(db, BOT_TOKEN);
const friends = createFriends(db, traces);
const fairness = createFairness(db);
const stats = createStats(db);
const journal = createJournal(db);
const ownerId = Number(OWNER_ID) || undefined;
const bot = createBot({
  token: BOT_TOKEN,
  reminders,
  friends,
  gameUrl,
  channelNames: parseChannels(CHANNELS),
  ownerId,
  describeStats: () => `${stats.describe(Date.now(), fairness.countCheaters())}\n\n${journal.describe()}`,
});
const rarity = createRarity(db, journal);
const server = createApp({
  saves,
  reminders,
  friends,
  fairness,
  stats,
  channelRewards: createChannelRewards(db),
  ads: createAds(db),
  devMode: createDevMode(db, saves),
  playerGardens: createPlayerGardens(db),
  contest: createContest(db, traces),
  rarity,
  wheel: createWheel(db, journal, rarity, undefined, traces),
  journal,
  market: createMarket(db, journal),
  ownerId,
  getChannels: bot.getChannels,
  isSubscribed: bot.isSubscribed,
  removePlayer: createPlayerRemoval(db, traces),
  getInviteUrl: bot.getInviteUrl,
  botToken: BOT_TOKEN,
  staticDir: STATIC_DIR || undefined,
  allowedOrigins: ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
});

bot.start();

server.listen(Number(PORT), HOST, () => console.log(`Сервер игры: http://${HOST}:${PORT}`));

const stop = async () => {
  await bot.stop();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  server.closeIdleConnections();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
