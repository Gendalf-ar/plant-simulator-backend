// Копия сохранений. Без параметров – одна копия, --daily – раз в сутки, --check – проверка, что копии делаются
import { setTimeout as sleep } from 'node:timers/promises';
import { createBackup, getBackupAge } from '../src/backups.ts';

const HOUR = 60 * 60 * 1000;
const { DB_FILE = 'data/game.db', BACKUP_DIR = 'backups', BACKUP_KEEP } = process.env;
const keep = Number(BACKUP_KEEP) || 14;

const run = async () => {
  const { name, count } = await createBackup(DB_FILE, BACKUP_DIR, keep);
  console.log(`Копия готова: ${name}, сохранений: ${count}`);
};

if (process.argv.includes('--check')) {
  process.exit(getBackupAge(BACKUP_DIR) < 26 * HOUR ? 0 : 1);
} else if (process.argv.includes('--daily')) {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(0));
  for (;;) {
    let wait = 24 * HOUR - getBackupAge(BACKUP_DIR);
    if (wait <= 0) {
      try {
        await run();
        wait = 24 * HOUR;
      } catch (error) {
        console.error('Не удалось сделать копию, повтор через час:', error instanceof Error ? error.message : error);
        wait = HOUR;
      }
    }
    // Не дольше часа за раз: после сна компьютера копия не должна опоздать на сутки
    await sleep(Math.min(wait, HOUR));
  }
} else {
  await run();
}
