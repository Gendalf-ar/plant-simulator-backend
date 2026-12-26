// Возвращает сохранения из копии: node scripts/restore.ts game-….db. Без имени показывает список
import { listBackups, restoreBackup } from '../src/backups.ts';

const { DB_FILE = 'data/game.db', BACKUP_DIR = 'backups' } = process.env;
const name = process.argv[2];

if (!name) {
  const names = listBackups(BACKUP_DIR);
  console.log(names.length ? `Копии:\n${names.join('\n')}` : 'Копий пока нет');
} else {
  try {
    const { count, previous } = await restoreBackup(DB_FILE, BACKUP_DIR, name);
    console.log(`Восстановлено из ${name}, сохранений: ${count}`);
    if (previous) console.log(`Прежние сохранения лежат в ${previous}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
