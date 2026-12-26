import { createApp } from './app.ts';
import { openSaves } from './saves.ts';

const { BOT_TOKEN, PORT = '3000', HOST = '127.0.0.1', DB_FILE = 'data/game.db', STATIC_DIR, ALLOWED_ORIGINS = '' } = process.env;

if (!BOT_TOKEN) {
  console.error('Не задан BOT_TOKEN. Скопируйте .env.example в .env и впишите токен от @BotFather');
  process.exit(1);
}

const saves = openSaves(DB_FILE);
const server = createApp({
  saves,
  botToken: BOT_TOKEN,
  staticDir: STATIC_DIR || undefined,
  allowedOrigins: ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
});

server.listen(Number(PORT), HOST, () => console.log(`Сервер игры: http://${HOST}:${PORT}`));

const stop = () => {
  server.close(() => {
    saves.close();
    process.exit(0);
  });
  server.closeIdleConnections();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
