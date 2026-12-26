import { createApp } from './app.ts';
import { createBot } from './bot.ts';
import { openDatabase } from './database.ts';
import { createReminders } from './reminders.ts';
import { createSaves } from './saves.ts';

const { BOT_TOKEN, PORT = '3000', HOST = '127.0.0.1', DB_FILE = 'data/game.db', STATIC_DIR, GAME_URL, ALLOWED_ORIGINS = '' } = process.env;

if (!BOT_TOKEN) {
  console.error('Не задан BOT_TOKEN. Скопируйте .env.example в .env и впишите токен от @BotFather');
  process.exit(1);
}

// Telegram открывает игры только по https
const gameUrl = GAME_URL?.startsWith('https://') ? GAME_URL : undefined;
if (!gameUrl) console.warn('GAME_URL не задан или начинается не с https://. Бот будет работать без кнопки «Играть»');

const db = openDatabase(DB_FILE);
const reminders = createReminders(db);
const server = createApp({
  saves: createSaves(db),
  reminders,
  botToken: BOT_TOKEN,
  staticDir: STATIC_DIR || undefined,
  allowedOrigins: ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
});

const bot = createBot({ token: BOT_TOKEN, reminders, gameUrl });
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
