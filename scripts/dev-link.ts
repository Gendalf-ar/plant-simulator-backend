// Ссылка для проверки игры в обычном браузере под выдуманным игроком:
//   npm run dev-link -- [id игрока] [адрес игры]
// Не показывайте её посторонним: сутки по ней можно войти под этим id
import { createInitData } from '../src/telegram.ts';

const [id = '1', url = 'http://localhost:5173/'] = process.argv.slice(2);
const { BOT_TOKEN } = process.env;
if (!BOT_TOKEN) throw new Error('Не задан BOT_TOKEN');

const initData = createInitData({ id: Number(id), first_name: `Игрок ${id}` }, BOT_TOKEN);
console.log(`${url}#tgWebAppData=${encodeURIComponent(initData)}&tgWebAppVersion=8.0&tgWebAppPlatform=web`);
