import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const NAME = /^game-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.db$/;

/** Готовые копии, от старых к новым */
export const listBackups = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir).filter((name) => NAME.test(name)).sort() : [];

/** Сколько миллисекунд прошло с последней копии */
export const getBackupAge = (dir: string, now = Date.now()): number => {
  const last = listBackups(dir).at(-1);
  return last ? now - statSync(join(dir, last)).mtimeMs : Infinity;
};

/** Проверяет, что файл – целая база игры. Возвращает число сохранений */
export const checkDatabase = (file: string): number => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const result = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
    if (result.integrity_check !== 'ok') throw new Error(`Файл повреждён: ${result.integrity_check}`);
    return (db.prepare('SELECT count(*) AS count FROM saves').get() as { count: number }).count;
  } finally {
    db.close();
  }
};

/**
 * После возврата копии номера сделок продолжаются с нынешнего времени, а не с тех, что были в копии:
 * прежние номера телефоны игроков уже видели и новую сделку под таким номером пропустили бы
 */
const skipJournalNumbers = (file: string) => {
  const db = new DatabaseSync(file);
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'journal'").get()) return;
    const now = Math.floor(Date.now() / 1000);
    const { changes } = db.prepare("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'journal'").run(now);
    if (Number(changes) === 0) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('journal', ?)").run(now);
  } finally {
    db.close();
  }
};

const removeDatabase = (file: string) => {
  for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(file + suffix, { force: true });
};

/** Делает копию работающей базы, проверяет её и удаляет самые старые сверх keep */
export const createBackup = async (dbFile: string, dir: string, keep: number, now = new Date()) => {
  if (!existsSync(dbFile)) throw new Error(`Нет файла с сохранениями: ${dbFile}`);
  mkdirSync(dir, { recursive: true });
  const name = `game-${now.toISOString().slice(0, 19).replace('T', '_').replaceAll(':', '-')}.db`;
  const temp = join(dir, `${name}.tmp`);
  removeDatabase(temp);
  const db = new DatabaseSync(dbFile);
  let count: number;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    await backup(db, temp);
    // Копия должна быть одним файлом, без соседнего журнала
    const copy = new DatabaseSync(temp);
    copy.exec('PRAGMA journal_mode = DELETE');
    copy.close();
    count = checkDatabase(temp);
    renameSync(temp, join(dir, name));
  } finally {
    db.close();
    removeDatabase(temp);
  }
  for (const old of listBackups(dir).slice(0, -Math.max(1, keep))) rmSync(join(dir, old));
  return { name, count };
};

/** Возвращает сохранения из копии. Сервер в это время должен быть остановлен */
export const restoreBackup = async (dbFile: string, dir: string, name: string) => {
  if (!NAME.test(name)) throw new Error(`Это не похоже на имя копии: ${name}`);
  const source = join(dir, name);
  if (!existsSync(source)) throw new Error(`Нет такой копии: ${name}`);
  const count = checkDatabase(source);
  const temp = `${dbFile}.restore`;
  copyFileSync(source, temp);
  skipJournalNumbers(temp);
  // Нынешние сохранения не пропадают: их можно вернуть, если выбрана не та копия
  let previous: string | null = null;
  if (existsSync(dbFile)) {
    previous = `${dbFile}.before-restore`;
    removeDatabase(previous);
    const db = new DatabaseSync(dbFile);
    try {
      await backup(db, previous);
    } finally {
      db.close();
    }
    removeDatabase(dbFile);
  }
  renameSync(temp, dbFile);
  return { count, previous };
};
